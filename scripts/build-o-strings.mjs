/**
 * 《琴弦呀，琴弦》钢琴独奏，按 BV12kbS6ZEX6 三页谱面录入。
 * 在项目根目录执行 node scripts/build-o-strings.mjs，生成本地曲库包。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LibraryStore } from '../server/library-store.mjs';
import { encodeMidiBuffer, parseMidiBuffer } from '../server/midi-binary.mjs';
import { validateMusicXml, parseMusicXmlMetadata } from '../server/musicxml-tools.mjs';

const id = 'o-strings-my-strings';
const root = fileURLToPath(new URL('../', import.meta.url));
const title = 'O Strings, My Strings';
const cn = '琴弦呀，琴弦';
const subtitleCn = cn + ' · 原神';
const subtitleEn = 'Where Mercy Endures';
const author = '姜以君 @ HOYO-MiX';
const source = 'https://www.bilibili.com/video/BV12kbS6ZEX6/';
const pianoArranger = '梅特纳的萍卡美娜';
const keys = { 1: -1, 5: -3, 13: -4, 29: -2 };
const keyAt = m => Object.entries(keys).filter(([n]) => +n <= m).at(-1)[1];

// 同一符干的音连写，b、# 表示实际变音。默认八分，冒号后为十六分音符的个数。
// 竖线分隔符杠组，斜杠前后分别为同一行的两条独立声部。
const bars = [];
function bar(rh, lh) { bars.push([rh, lh]); }
const a = 'A4D5:1 C5E5:1 D5F5:1 E5G5:1 | F5A5 D5 | F5A5:3 A5:1 | G5Bb5:1 F5A5:1 E5G5:1 D5F5:1';
const b = 'E5G5 C5 E5G5 C5 | E5G5:3 G5:1 | F5A5:1 E5G5:1 D5F5:1 C5E5:1';
const c = 'D5F5 Bb4 D5F5 Bb4 | D5F5:3 F5:1 | E5G5:1 D5F5:1 C5E5:1 Bb4D5:1';
bar(a, 'D2D3 A3 | D4F4:4 | D3 A3 | D4F4:4');
bar(b, 'D3 G3 | C4E4:4 | D3 G3 | C4E4:4');
bar(c, 'D3 F3 | Bb3D4:4 | D3 F3 | Bb3D4:4');
bar('D5F5 Bb4 D5F5 Bb4 | A4C#5 Bb4D5 | C#5E5:4', 'G2 D3 Bb3 D4 | A2 E3 | C#4:4');

const answer = 'r | C5Eb5:1 D5F5:1 | Eb5G5 D5F5:1 C5Eb5:1';
const sixth = 'D5F5 Bb4Bb5 | D5F5:4 | r | Bb4D5:1 C5Eb5:1 | D5F5 C5Eb5:1 Bb4D5:1';
const seventh = 'C5Eb5 G4G5 | C5Eb5:3 Ab4C5:1 | Bb4D5 C5Eb5 Bb4D5 G4Bb4';
bar('Eb4G4C5:4 | C5Eb5G5:4 | ' + answer, 'C2C3:8 | Ab1Ab2:8');
bar(sixth, 'Bb1Bb2:8 | G1G2:8');
bar(seventh, 'F1F2:8 | G1G2:8');
bar('Eb4Ab4C5:8 | r | G4Bb4:1 Ab4C5:1 | Bb4D5 Ab4C5:1 G4Bb4:1', 'Ab1Ab2:8 | Bb1Bb2:8');
bar('Eb4C5 G4G5 | G4Eb5G5:4 | ' + answer, 'C3 G3 | Eb4:4 | Ab2 Eb3 | C4:4');
bar(sixth, 'Bb2 F3 | D4:4 | G2 D3 | Bb3:4');
bar(seventh, 'F2 C3 | Ab3:4 | G2 D3 | Bb3:4');
bar('G4C5:16 / F4:8 E4:8', 'C3 G3 C4 F4 | C4:8');

// 第 13—20 小节，旋律移到下方谱表，右手每两拍一组短连线。
const x = 'r | F5 C5C6 F5';
const y = 'r | Eb5 Bb4Bb5 Eb5';
const z = 'r | Db5 Ab4Ab5 Db5';
const echo = [x + ' | ' + x, y + ' | ' + y, z + ' | ' + y, z + ' | ' + y];
bar(echo[0], 'F2C3F3:4 | C3Ab3C4:4 | Db2Db3 | F3Ab3:1 G3Bb3:1 | Ab3C4 G3Bb3:1 F3Ab3:1');
bar(echo[1], 'G3Bb3 Eb3Eb4 | G3Bb3:4 | C2C3 | Eb3G3:1 F3Ab3:1 | G3Bb3 F3Ab3:1 Eb3G3:1');
bar(echo[2], 'F3Ab3 C3C4 | F3Ab3:3 Db3F3:1 | C3G3 F3Ab3 Eb3G3 Eb3');
bar(echo[3], 'Db2Ab2F3:8 | Eb2Eb3 | Eb3:1 F3:1 | G3 F2F3:1 Eb2Eb3:1');
bar(echo[0], 'F2C3F3 C3C4 | C3Ab3C4:4 | Db2Db3 | Ab2Ab3:1 Bb2Bb3:1 | C3C4 Bb2Bb3:1 Ab2Ab3:1');
bar(echo[1], 'Bb2Bb3 Eb3Eb4 | Bb2Bb3:4 | C2C3 | G2G3:1 Ab2Ab3:1 | Bb2Bb3 Ab2Ab3:1 G2G3:1');
bar(echo[2], 'Ab2Ab3 C3C4 | Ab2Ab3:3 F2F3:1 | G2G3 Ab2Ab3 G2G3 Eb2Eb3');
bar(echo[3], 'Db2Ab2F3:8 | Eb1Eb2 | Eb2Eb3:1 F2F3:1 | G2G3 F2F3:1 Eb2Eb3:1');

// 第二页。第 25—27 小节连续三次保留全音符 F2。
const highA = 'C5F5:1 Eb5G5:1 F5Ab5:1 G5Bb5:1 | Ab5C6 F5 | Ab5C6:3 C6:1 | Bb5Db6:1 Ab5C6:1 G5Bb5:1 F5Ab5:1';
const highB = 'G5Bb5 Eb5 G5Bb5 Eb5 | G5Bb5:3 Bb5:1 | Ab5C6:1 G5Bb5:1 F5Ab5:1 Eb5G5:1';
const highC = 'F5Ab5 Db5 F5Ab5 Db5 | F5Ab5:3 Ab5:1 | G5Bb5:1 F5Ab5:1 Eb5G5:1 Db5F5:1';
bar(highA, 'F2F3 C4 F4 Ab3 | F3 C4 F4 Ab3');
bar(highB, 'F3 Bb3 G4 Bb3 | F3 Bb3 G4 Bb3');
bar(highC, 'F3 Db4 Ab4 Db4 | F3 Db4 Ab4 Db4');
bar('F5Ab5 Db5 F5Ab5 Db5 | E5G5 F5 C5E5 E5G5', 'F3 Bb3 F4 Bb3 | C3 Bb3C4 E4 Bb3C4');
bar(highA, 'F3 C4 Ab3F4 C4 | Ab3F4 C4 Ab3F4 C4 / F2:16');
bar(highB, 'Eb3 Bb3 G3Eb4 Bb3 | G3Eb4 Bb3 G3Eb4 Bb3 / F2:16');
bar('Bb4Bb5 F5 Bb4Bb5 F5 | Bb4Bb5 F5 Bb4Bb5 F5', 'F3 Bb3 F3D4 Bb3 | F3D4 Bb3 F3D4 Bb3 / F2:16');
bar('Bb4Bb5 F5 Bb4Bb5 F5 | E5G5C6E6:4 F#5A5D6F#6:4', 'C2C3 G3 C4E4 G3 | D2D3 A3 C4F#4 A3');

// 第 29—44 小节，八度线交接处按实际发声音高记谱。
const theme = [
  'G4G5:1 A4A5:1 Bb4Bb5:1 C5C6:1 | D5D6 G4G5 | D5D6:3 D5D6:1 | Eb5Eb6:1 D5D6:1 C5C6:1 Bb4Bb5:1',
  'C5C6 F5 C5C6 F5 | C5C6:3 C5C6:1 | D5D6:1 C5C6:1 Bb4Bb5:1 A4A5:1',
  'Bb4Bb5 Eb5 Bb4Bb5 Eb5 | Bb4Bb5:3 Bb4Bb5:1 | C5C6:1 Bb4Bb5:1 A4A5:1 G4G5:1',
  'A4A5 D5F#5 A4A5 D5F#5 | G4G5 A4A5 Bb4Bb5:4',
];
const rising = 'A4A5 D5F#5 A4A5 D5F#5 | G4G5 A4A5 Bb4Bb5 C5C6';
const up = line => line.replace(/([A-G][b#]?)(\d)/g, (_, step, oct) => step + (+oct + 1));
bar(theme[0], 'G1G2 D3 G3Bb3 D3 | C3 G3 Bb3Eb4 G3');
bar(theme[1], 'F2 F3 A3C4 F3 | Bb2 F3 A3D4 F3');
bar(theme[2], 'Eb2 Bb2 Eb3G3 Bb2 | C2 G3 Bb3Eb4 G3');
bar(theme[3], 'D2 D3 F#3C4 D3 | G2 D3 Bb3D4 G3');
bar(up(theme[0]), 'G1G2 D3 G3Bb3 D3 | C2C3:1 Eb3:1 G3 | Bb3Eb4 G3');
bar(up(theme[1]), 'F2F3 A3 C4F4 A3 | Bb1Bb2:1 F3:1 A3 | A3D4 F3');
bar(up(theme[2]), 'Eb2Eb3 G3 Bb3Eb4 G3 | C2C3:1 Eb3:1 G3 | Bb3Eb4 G3');
bar(up(rising), 'D2D3 D3 F#3C4 D3 | G1G2 D3 Bb3D4 G3');

const grand = [
  'D5G5D6:1 A4A5:1 Bb4Bb5:1 C5C6:1 | D5D6 G4G5 | D5D6:3 G5G6:1 | G5G6:1 F5F6:1 Eb5Eb6:1 D5D6:1',
  'C5C6 F5 C5C6 F5 | C5C6:3 F5F6:1 | F5F6:1 Eb5Eb6:1 D5D6:1 C5C6:1',
  'Bb4Bb5 Eb5 Bb4Bb5 Eb5 | Bb4Bb5:3 Eb5Eb6:1 | Eb5Eb6:1 D5D6:1 C5C6:1 Bb4Bb5:1',
];
const bass = [
  'G1G2 D3 G3Bb3 D3 | G2G3:1 A2A3:1 Bb2Bb3:1 C3C4:1 | D3D4 Bb2Bb3',
  'F2F3 A3C4 | F3F4:1 Eb3Eb4:1 D3D4:1 C3C4:1 | D2D3 A3 D4F4 A3',
  'Eb2Eb3:3 Eb3Eb4:1 | Eb3Eb4:1 D3D4:1 C3C4:1 Bb2Bb3:1 | C2C3 G3 Bb3Eb4 G3',
];
bar(grand[0].replace('D5G5D6', 'D6G6D7'), bass[0]);
bar(grand[1], bass[1]);
bar(grand[2], bass[2]);
bar(rising, 'D2D3:3 A2A3:1 | G2G3:1 A2A3:1 Bb2Bb3:1 A2A3:1 | G2G3 G3 Bb3D4G4 G3');
bar(up(grand[0]).replace('D6G6D7', 'D5G5D6'), bass[0]);
bar(up(grand[1]), bass[1]);
bar(up(grand[2]), bass[2]);
bar(up('A4A5 D5F#5 A4A5 D5F#5 | G4G5 Bb4Bb5 A4A5 F4F5'), 'D3 A3 D4F#4 A3 | Eb2Eb3:4 F2F3:4');

// 第三页尾声。第 47 小节左手随音区切换谱号。
bar('G5:3 G5:1 | D6:4 | r | Bb5:1 C6:1 | D6 C6:1 Bb5:1', 'G3 D4 | Bb4:4 | Eb3 Bb3 | G4:4');
bar('C6 F6 | C6:4 | r | A5:1 Bb5:1 | C6 Bb5:1 A5:1', 'F3 C4 | A4:4 | D3 A3 | F4:4');
bar('Bb5 C6 Bb5 G5 | A5 Bb5 A5 F#5', 'C3:4 Eb4G4Bb4:4 D3:4 D4F#4C5:4');
bar('Bb4D5G5:16', 'G2G3:16');
assert.equal(bars.length, 48);

function readPitch(s) {
  const [, step, sign, oct] = /^([A-G])([b#]?)(\d)$/.exec(s);
  const alter = sign === 'b' ? -1 : sign === '#' ? 1 : 0;
  const midi = (+oct + 1) * 12 + [0, 2, 4, 5, 7, 9, 11]['CDEFGAB'.indexOf(step)] + alter;
  assert(midi >= 21 && midi <= 108);
  return { step, alter, oct: +oct, midi };
}

function parseVoice(str, m, staff, layer) {
  const events = [];
  let tick = 0;
  for (const group of str.split('|')) {
    const tokens = group.trim().split(/\s+/);
    for (const [i, token] of tokens.entries()) {
      const [sound, length = '2'] = token.split(':');
      const names = sound === 'r' ? [] : sound.match(/[A-G][b#]?\d/g);
      if (sound !== 'r') assert.equal(names.join(''), sound);
      const pitches = names.map(readPitch);
      const dur = +length;
      const beams = [];
      if (dur < 4 && tokens.length > 1) {
        beams.push(i === 0 ? 'begin' : i === tokens.length - 1 ? 'end' : 'continue');
        if (dur === 1) {
          const prev = tokens[i - 1]?.endsWith(':1');
          const next = tokens[i + 1]?.endsWith(':1');
          beams.push(prev ? (next ? 'continue' : 'end') : next ? 'begin' : i ? 'backward hook' : 'forward hook');
        }
      }
      const staccato = staff === 2 && m >= 21 && m <= 27 && !layer;
      events.push({ m, tick, dur, pitches, beams, staccato, staff, layer });
      tick += dur;
    }
  }
  assert.equal(tick, 16, '请核对小节 ' + m + ' 的谱表 ' + staff);
  return events;
}
const score = bars.map((pair, i) => pair.flatMap((str, s) =>
  str.split('/').map((voice, j) => parseVoice(voice, i + 1, s + 1, j))));
const events = score.flat(2);

const lineStarts = [1, 4, 9, 13, 17, 21, 24, 27, 30, 33, 36, 39, 42, 45];
const pageStarts = [1, 21, 36];
const sections = [
  [1, '引子'], [5, '主题'], [9, '应答'], [13, '左手旋律'], [17, '八度变奏'],
  [21, '再现'], [25, '渐强'], [29, '宽广地'], [33, '高八度'], [37, '高潮'],
  [41, '高音回响'], [45, '尾声'],
].map(([start, label], i, all) => ({ start, label, end: (all[i + 1]?.[0] ?? 49) - 1 }));
const header = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work><work-title>${title}</work-title></work>
  <movement-title>${title}</movement-title>
  <identification>
    <creator type="composer">${author}</creator>
    <creator type="arranger">${author}</creator>
    <creator type="lyricist">项柳 / Nikolai Novichkov</creator>
    <rights>℗ 2026 miHoYo</rights>
    <source>${source}</source>
    <miscellaneous>
      <miscellaneous-field name="source-cn">${subtitleCn}</miscellaneous-field>
      <miscellaneous-field name="source-en">${subtitleEn}</miscellaneous-field>
      <miscellaneous-field name="album-cn">原神-悯宥慈怜之垠</miscellaneous-field>
      <miscellaneous-field name="piano-arrangement">${pianoArranger}</miscellaneous-field>
      <miscellaneous-field name="arranger-label">编曲</miscellaneous-field>
    </miscellaneous>
  </identification>
  <defaults>
    <scaling><millimeters>7</millimeters><tenths>40</tenths></scaling>
    <page-layout><page-height>1697</page-height><page-width>1200</page-width></page-layout>
    <word-font font-family="Consolas, SimSun" font-size="11"/>
  </defaults>
  <credit page="1"><credit-type>title</credit-type><credit-words default-x="600" default-y="1620" justify="center" font-size="22" font-family="SimSun">${cn}</credit-words></credit>
  <credit page="1"><credit-type>subtitle</credit-type><credit-words default-x="600" default-y="1580" justify="center" font-size="14" font-family="Consolas">${title}</credit-words></credit>
  <credit page="1"><credit-type>composer</credit-type><credit-words default-x="1130" default-y="1540" justify="right" font-family="Consolas, SimSun">作曲、编曲　${author}</credit-words></credit>
  <credit page="1"><credit-type>arranger</credit-type><credit-words default-x="1130" default-y="1515" justify="right" font-family="SimSun">钢琴改编　${pianoArranger}</credit-words></credit>
  <part-list>
    <score-part id="P1">
      <part-name>钢琴</part-name>
      <score-instrument id="P1-I1"><instrument-name>Acoustic Grand Piano</instrument-name></score-instrument>
      <midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>1</midi-program></midi-instrument>
    </score-part>
  </part-list>
  <part id="P1">`;
const footer = '  </part>\n</score-partwise>\n';
const clef = (n, sign) => `<clef number="${n}"><sign>${sign}</sign><line>${sign === 'G' ? 2 : 4}</line></clef>`;
function attributes(m, first) {
  const key = `<key><fifths>${keyAt(m)}</fifths><mode>minor</mode></key>`;
  if (!first) return keys[m] ? '<attributes>' + key + '</attributes>' : '';
  const time = '<time symbol="common"' + (m === 1 ? '' : ' print-object="no"') +
    '><beats>4</beats><beat-type>4</beat-type></time>';
  return '<attributes><divisions>4</divisions>' + key + time + '<staves>2</staves>' +
    clef(1, 'G') + clef(2, 'F') + '</attributes>';
}
const direction = (body, staff = 1, where = 'below', bpm = 0) =>
  `<direction placement="${where}"><direction-type>${body}</direction-type><staff>${staff}</staff>${bpm ? '<sound tempo="' + bpm + '"/>' : ''}</direction>`;
const words = (s, where) => direction(`<words font-style="italic" font-family="Consolas">${s}</words>`, 1, where);
const dynamic = d => direction(`<dynamics><${d}/></dynamics>`);
const speeds = { '1.0': 65, '47.0': 60, '47.6': 50, '47.12': 40, '48.0': 48 };
const dynamics = { '1.0': 'p', '9.0': 'mp', '21.0': 'mp', '25.0': 'mf',
  '29.0': 'f', '37.0': 'ff', '45.0': 'p', '47.4': 'pp' };
const remarks = {
  '1.4': words('dolce'), '5.0': words('sostenuto'), '13.0': words('marcato'),
  '29.0': words('espress.', 'above'), '29.1': words('largamente'),
  '37.1': words('grandioso', 'above'), '47.0': words('rit.'),
};
function rightDirections(m, t, first, last) {
  const pos = m + '.' + t;
  let out = '';
  if (pos === '1.0') {
    out += '<direction placement="above">' +
      '<direction-type><words font-weight="bold" font-family="Consolas">Con moto</words></direction-type>' +
      '<direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>65</per-minute></metronome></direction-type>' +
      '<staff>1</staff><sound tempo="65"/></direction>';
  } else if (speeds[pos]) {
    out += direction('<metronome print-object="no"><beat-unit>quarter</beat-unit><per-minute>' +
      speeds[pos] + '</per-minute></metronome>', 1, 'above', speeds[pos]);
  }
  if (dynamics[pos]) out += dynamic(dynamics[pos]);
  if (remarks[pos]) out += remarks[pos];
  if (pos === '28.0' || pos === '36.0') out += direction('<wedge type="crescendo"/>');
  if (pos === '44.8') out += direction('<wedge type="diminuendo"/>');
  if (['28.16', '36.16', '44.16'].includes(pos)) out += direction('<wedge type="stop"/>');
  // 独立显示每行时补齐跨行八度线，完整谱保留两条原有的长线。
  if (pos === '33.0' || pos === '41.1' || (first && (pos === '36.0' || pos === '42.0')))
    out += direction('<octave-shift type="down" size="8" number="1"/>', 1, 'above');
  if (pos === '37.1' || pos === '44.16' || (last && (pos === '35.16' || pos === '41.16')))
    out += direction('<octave-shift type="stop" size="8" number="1"/>', 1, 'above');
  return out;
}
function pedalBeats(m) {
  if (m === 48) return [];
  if (m <= 3 || [21, 22, 23, 25, 26, 27].includes(m)) return [0];
  return m === 44 ? [0, 2, 3] : [0, 2];
}
const pedal = type => direction(`<pedal type="${type}" line="no" sign="yes"/>`, 2);
const noteTypes = { 1: '16th', 2: 'eighth', 3: 'eighth', 4: 'quarter', 8: 'half', 16: 'whole' };
function noteXml(e, accidentals) {
  const { m, tick, dur, pitches, beams, staff, layer } = e;
  const voice = staff === 1 ? 1 + layer : 5 + layer;
  const notes = pitches.length ? pitches : [null];
  return notes.map((p, i) => {
    let pitch = '<rest/>';
    let accidental = '';
    if (p) {
      const { step, oct, alter } = p;
      pitch = `<pitch><step>${step}</step>${alter ? '<alter>' + alter + '</alter>' : ''}<octave>${oct}</octave></pitch>`;
      const keyAlter = 'BEADGCF'.slice(0, -keyAt(m)).includes(step) ? -1 : 0;
      const prev = accidentals.get(step + oct) ?? keyAlter;
      const courtesy = (m === 5 && tick === 0 && step === 'C') || (m === 44 && step === 'F' && !alter);
      if (alter !== prev || courtesy) {
        accidental = '<accidental>' + ['flat', 'natural', 'sharp'][alter + 1] + '</accidental>';
        accidentals.set(step + oct, alter);
      }
    }
    let stem = '';
    if (p && dur !== 16) {
      if (staff === 1 && m === 12) stem = 'down';
      if (staff === 2 && (m === 12 || (m === 44 && tick < 8))) stem = 'down';
      if (staff === 2 && m >= 25 && m <= 27) stem = 'up';
      if (staff === 1 && m >= 13 && m <= 20) stem = 'down';
    }
    const beam = i ? '' : beams.map((v, j) => `<beam number="${j + 1}">${v}</beam>`).join('');
    let art = '';
    if (i === 0 && p) {
      if (e.staccato) art += '<articulations><staccato/></articulations>';
      if (m === 28 && staff === 1 && tick >= 8) art += '<articulations><tenuto/></articulations>';
      if (m >= 13 && m <= 20 && staff === 1 && [2, 4].includes(tick % 8))
        art += `<slur type="${tick % 8 === 2 ? 'start' : 'stop'}" number="1" placement="above"/>`;
      if (m === 48) art += '<fermata type="upright"/>';
    }
    return '<note>' + (i ? '<chord/>' : '') + pitch +
      `<duration>${dur}</duration><voice>${voice}</voice><type>${noteTypes[dur]}</type>` +
      (dur === 3 ? '<dot/>' : '') + accidental + (stem ? '<stem>' + stem + '</stem>' : '') +
      `<staff>${staff}</staff>` + beam + (art ? '<notations>' + art + '</notations>' : '') + '</note>';
  }).join('\n      ');
}
function measureXml(m, first, last, whole) {
  const body = [];
  if (whole && m !== 1 && lineStarts.includes(m))
    body.push(pageStarts.includes(m) ? '<print new-page="yes"/>' : '<print new-system="yes"/>');
  body.push(attributes(m, first));
  const accidentals = [null, new Map(), new Map()];
  const ped = pedalBeats(m);
  for (const [idx, stream] of score[m - 1].entries()) {
    if (idx) body.push('<backup><duration>16</duration></backup>');
    for (const e of stream) {
      const { tick, layer, staff } = e;
      if (staff === 1 && !layer) body.push(rightDirections(m, tick, first, last));
      if (staff === 2 && !layer) {
        if (m === 47 && tick) body.push('<attributes>' + clef(2, tick === 8 ? 'F' : 'G') + '</attributes>');
        if (ped.includes(tick / 4)) {
          if (tick) body.push(pedal('stop'));
          body.push(pedal('start'));
        }
      }
      body.push(noteXml(e, accidentals[staff]));
    }
    if (!idx) body.push(rightDirections(m, 16, first, last));
    if (stream[0].staff === 2 && !stream[0].layer) {
      if (ped.length) body.push(pedal('stop'));
      if (m === 47) body.push('<attributes>' + clef(2, 'F') + '</attributes>');
    }
  }
  // OSMD 会把踏板释放符号贴到左手末音。仅在分行视图补充排版用的隐形休止符，
  // 使最后一个长音下的 Ped. 和释放符号分开，不改总谱、发声音符或踏板时刻。
  if (!whole && [5, 6, 7, 8, 12, 44].includes(m)) {
    body.push('<backup><duration>16</duration></backup>');
    const spacers = m === 8 ? Array(8).fill(2) : [8, 6, 2];
    for (const d of spacers) {
      const type = d === 6 ? '<type>quarter</type><dot/>' : '<type>' + noteTypes[d] + '</type>';
      body.push('<note print-object="no"><rest/><duration>' + d + '</duration><voice>7</voice>' +
        type + '<staff>2</staff></note>');
    }
  }
  if ([4, 12, 28, 48].includes(m))
    body.push(`<barline location="right"><bar-style>${m === 48 ? 'light-heavy' : 'light-light'}</bar-style></barline>`);
  return '    <measure number="' + m + '">\n      ' + body.filter(Boolean).join('\n      ') + '\n    </measure>';
}
function render(start, end, whole = false) {
  const measures = [];
  for (let m = start; m <= end; m++) measures.push(measureXml(m, m === start, m === end, whole));
  return [header, ...measures, footer].join('\n');
}

// 从同一份谱面生成 MIDI 和浏览器时间轴。第 47 小节的速度点取自视频击键间隔。
// 末和弦为延长记号，留五秒持续音和短暂自然释放。
const ppq = 480;
const at = (m, beat) => Math.round(((m - 1) * 4 + beat) * ppq);
const tempos = Object.entries(speeds).map(([key, bpm]) => {
  const [m, tick] = key.split('.').map(Number);
  return { tick: at(m, tick / 4), bpm };
});
const round = n => +n.toFixed(6);
function seconds(tick) {
  let time = 0;
  for (const [i, change] of tempos.entries()) {
    if (change.tick >= tick) break;
    time += (Math.min(tick, tempos[i + 1]?.tick ?? tick) - change.tick) * 60 / (ppq * change.bpm);
  }
  return round(time);
}
const measureStarts = score.map((_, i) => seconds(at(i + 1, 0)));
const measureDurations = score.map((_, i) => round(seconds(at(i + 1, 4)) - measureStarts[i]));
const beatTimes = { 46: [0, 1.5, 3, 4].map(b => [b, round(seconds(at(47, b)) - measureStarts[46])]) };
const notes = [], pedalSpans = [], controlChanges = [], midiNotes = [];
function velocity(e, index) {
  // 按谱面力度、旋律所在声部、重拍及渐强渐弱记号分配触键。
  const { m, tick, staff, pitches } = e;
  const melody = m >= 13 && m <= 20 ? 2 : 1;
  let v = m < 5 ? 56 : m < 9 ? 60 : m < 13 ? 66 : m < 21 ? 69 :
    m < 25 ? 64 : m < 29 ? 77 : m < 33 ? 88 : m < 37 ? 90 :
    m < 45 ? 99 : m < 47 ? 55 : m === 47 && tick < 4 ? 47 : 39;
  if (m === 28 || m === 36) v += Math.round(10 * tick / 16);
  if (m === 44 && tick >= 8) v -= Math.round(32 * (tick - 8) / 8);
  if (staff !== melody) v -= 12;
  if (index < pitches.length - 1) v -= 5;
  if (tick === 0) v += 4;
  else if (tick % 4 === 0) v += 2;
  else if (tick % 2) v -= 2;
  return v;
}
for (const e of events) {
  const { m, tick, dur, pitches, staff } = e;
  const b = tick / 4, sd = dur / 4;
  const d = e.staccato ? sd * 0.55 : sd;
  for (const [index, p] of pitches.entries()) {
    const vel = velocity(e, index);
    notes.push({ m, b, d, sd, p: p.midi, h: staff, v: round(vel / 127), partId: 'P1', partSlug: 'piano', channel: 0, program: 0 });
    midiNotes.push({ midi: p.midi, startTick: at(m, b), durationTicks: Math.round(d * ppq), velocity: vel });
  }
}
for (let m = 1; m <= score.length; m++) {
  const beats = pedalBeats(m);
  for (const [i, beat] of beats.entries()) {
    const start = at(m, beat), end = at(m, beats[i + 1] ?? 4) - 30;
    pedalSpans.push({ start: seconds(start), end: seconds(end), partId: 'P1', channel: 0 });
    controlChanges.push({ tick: start, controller: 64, value: 127 }, { tick: end, controller: 64, value: 0 });
  }
}
const timing = {
  total: 180.07, measureStarts, measureDurations, measureBeats: score.map(() => 4),
  beatTimes, sections, pedalSpans, notes,
};
const midiBuffer = encodeMidiBuffer({
  ppq, tempos, timeSignatures: [{ tick: 0, numerator: 4, denominator: 4 }],
  keySignatures: Object.entries(keys).map(([m, fifths]) => ({ tick: at(+m, 0), fifths, mode: 'minor' })),
  tracks: [{ name: title + ' - Piano', channel: 0, program: 0, notes: midiNotes, controlChanges }],
});
const fullScoreXml = render(1, 48, true);
const systems = lineStarts.map((start, i) => ({
  index: i + 1, start, end: (lineStarts[i + 1] ?? 49) - 1,
  file: 'sys-' + String(i + 1).padStart(2, '0') + '.musicxml',
}));
const rendered = systems.map(s => render(s.start, s.end));
const meta = parseMusicXmlMetadata(fullScoreXml);
const midi = parseMidiBuffer(midiBuffer);
assert.equal(meta.totalMeasures, score.length);
assert.equal(meta.parts.length, 1);
assert.equal(meta.parts[0].staves, 2);
assert.equal(meta.parts[0].slug, 'piano');
assert.equal(meta.composer, author);
assert.equal(meta.arranger, author);
assert.equal(meta.title, title);
assert.equal(meta.initialTempo, 65);
assert.equal(notes.length, 1247);
assert.equal(new Set(midiNotes.map(n => n.startTick)).size, 484);
assert.equal(midi.tracks.flatMap(t => t.notes).length, notes.length);
assert.equal(midi.totalTicks, at(48, 4));
assert(Math.abs(midi.durationSeconds - seconds(at(48, 4))) < 0.001);
for (const xml of [fullScoreXml, ...rendered]) assert(validateMusicXml(xml).valid);
const library = new LibraryStore(root);
const out = path.join(library.libraryDir, id);
const prev = library.getScore(id);
if (fs.existsSync(out) && (!prev || prev.referenceVideo !== source || !process.argv.includes('--replace'))) {
  throw new Error('目标目录已存在。仅确认要重建同一视频的曲库包时才可使用 --replace。');
}
if (prev?.isPreset) throw new Error('与预置曲目的标识冲突');
Object.assign(meta, {
  sections, prebuiltSystems: true, durationSeconds: timing.total, createdAt: prev?.createdAt,
  source: 'uploaded-musicxml', originalFileName: title + '.musicxml',
  titleCn: cn, album: '原神-悯宥慈怜之垠 Where Mercy Endures', artist: 'HOYO-MiX',
  composerEn: 'Yijun Jiang', lyricists: ['项柳', 'Nikolai Novichkov'],
  releaseDate: '2026-09-14', disc: 1, track: 8, pianoArranger, referenceVideo: source,
  originalRecording: 'https://www.youtube.com/watch?v=TVEro-Ch9IY',
  releaseUrl: 'https://music.apple.com/us/album/6810716784',
});
fs.mkdirSync(path.join(out, 'systems'), { recursive: true });
for (const [i, s] of systems.entries()) fs.writeFileSync(path.join(out, 'systems', s.file), rendered[i]);
fs.writeFileSync(path.join(out, 'systems', 'manifest.json'), JSON.stringify({ systems }, null, 2) + '\n');
fs.writeFileSync(path.join(out, 'timing.json'), JSON.stringify(timing) + '\n');
library.saveScorePackage({
  id, meta, fullScoreXml, midiBuffer,
  partFiles: [{ fileName: 'piano.musicxml', xml: fullScoreXml }],
});
console.log(`${title} · ${score.length} 小节 · ${systems.length} 行 · ${notes.length} 个音 · ${pedalSpans.length} 次踏板`);
console.log(out);
