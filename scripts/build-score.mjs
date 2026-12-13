/**
 * Builds the built-in demonstration score package:
 *   public/scores/five-centimeters-piano/{meta.json,score.musicxml,parts/piano.musicxml,timing.json}
 *
 * The music itself is an original 82-measure study in A major written for this visual system.
 * It follows the reference's structural landmarks (rubato intro, A/B sections, a dense
 * 32nd-note climax at m.63, a morendo ending at m.82) without reproducing the published
 * arrangement. Title/credit metadata is kept to match the reference layout.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "public", "scores", "five-centimeters-piano");
const PARTS_DIR = path.join(OUT_DIR, "parts");
fs.mkdirSync(PARTS_DIR, { recursive: true });

const DIV = 8; // divisions per quarter note (32nd = 1)
const BAR = 32; // units per 4/4 measure
const TOTAL_MEASURES = 82;

// A major scale, degrees 0..6 (A B C# D E F# G#)
const SCALE_PC = [9, 11, 1, 2, 4, 6, 8];
const TRIAD = { 0: [0, 4, 7], 1: [0, 3, 7], 2: [0, 3, 7], 3: [0, 4, 7], 4: [0, 4, 7], 5: [0, 3, 7], 6: [0, 3, 6] };

const SECTIONS = [
  { id: "intro", label: "前奏", start: 1, end: 4, mark: null, tempo: 66, dyn: "mp", words: "Dolce, rubato" },
  { id: "a", label: "A段", start: 5, end: 8, mark: "A", tempo: 66, dyn: "p", words: "animato" },
  { id: "b", label: "B段", start: 9, end: 20, mark: "B", tempo: 64, dyn: "mf", words: "indolita ben marcato" },
  { id: "c", label: "C段", start: 21, end: 24, mark: "C", tempo: 64, dyn: "mp", words: "dolce" },
  { id: "d", label: "D段", start: 25, end: 28, mark: "D", tempo: 68, dyn: "mf", words: "più mosso" },
  { id: "e", label: "E段", start: 29, end: 36, mark: "E", tempo: 66, dyn: "mp", words: "leggiero" },
  { id: "f", label: "F段", start: 37, end: 40, mark: "F", tempo: 64, dyn: "mf", words: "cantabile" },
  { id: "g", label: "G段", start: 41, end: 48, mark: "G", tempo: 62, dyn: "mf", words: "con espressione" },
  { id: "g2", label: "G段", start: 49, end: 60, mark: null, tempo: 61, dyn: "mf", words: "sostenuto" },
  { id: "bridge", label: "桥段", start: 61, end: 62, mark: null, tempo: 60, dyn: "f", words: "poco a poco cresc." },
  { id: "h", label: "H段", start: 63, end: 72, mark: "H", tempo: 62, dyn: "f", words: "con slancio" },
  { id: "i", label: "I段", start: 73, end: 78, mark: "I", tempo: 60, dyn: "mf", words: "animato" },
  { id: "j", label: "J段", start: 79, end: 82, mark: "J", tempo: 56, dyn: "mp", words: "come prima" },
];

// system grouping: measures per line
const SYSTEMS = [];
function addSystems(start, end, group) {
  for (let m = start; m <= end; m += group) SYSTEMS.push([m, Math.min(end, m + group - 1)]);
}
addSystems(1, 60, 4);
addSystems(61, 72, 2);
addSystems(73, 78, 4);
addSystems(79, 82, 4);

function mulberry(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROGRESSIONS = {
  intro: [0, 4, 5, 3],
  a: [0, 4, 5, 3],
  b: [3, 0, 1, 4, 3, 0, 5, 4, 3, 0, 1, 4],
  c: [5, 3, 0, 4],
  d: [1, 4, 0, 5],
  e: [3, 4, 2, 5, 1, 4, 0, 4],
  f: [1, 4, 0, 3],
  g: [0, 3, 4, 0, 5, 3, 1, 4],
  g2: [3, 0, 1, 4, 3, 0, 5, 4, 3, 0, 1, 4],
  bridge: [5, 4],
  h: [5, 3, 0, 4, 5, 3, 1, 4, 0, 4],
  i: [3, 0, 1, 4, 0, 4],
  j: [0, 4, 3, 0],
};

function sectionOf(m) {
  return SECTIONS.find((s) => m >= s.start && m <= s.end);
}

function chordDegree(m) {
  const sec = sectionOf(m);
  const prog = PROGRESSIONS[sec.id] || PROGRESSIONS.a;
  return prog[(m - sec.start) % prog.length];
}

// model: measures[m] = { rh: [...], lh: [...], dirs: [...], bpm }
const measures = [];
const notesOut = [];

function midiOf(deg, octaveBase = 4) {
  // deg: scale degree index where 0 = A4 (69), negative allowed
  const oct = Math.floor(deg / 7);
  const pc = SCALE_PC[((deg % 7) + 7) % 7];
  const octave = octaveBase + oct; // A4 = octave 4 for A
  return (octave + 1) * 12 + pc;
}

function pitchXml(midi, alter = 0) {
  const names = ["C", "C", "D", "D", "E", "F", "F", "G", "G", "A", "A", "B"];
  const pc = ((midi % 12) + 12) % 12;
  const step = names[pc];
  const octave = Math.floor(midi / 12) - 1;
  const basePc = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[step];
  const acc = pc - basePc + alter;
  let s = `<pitch><step>${step}</step>`;
  if (acc !== 0) s += `<alter>${acc}</alter>`;
  s += `<octave>${octave}</octave></pitch>`;
  return s;
}

function typeOf(dur) {
  const map = {
    32: ["whole", 0], 24: ["half", 1], 16: ["half", 0], 12: ["quarter", 1],
    8: ["quarter", 0], 6: ["eighth", 1], 4: ["eighth", 0], 3: ["16th", 1],
    2: ["16th", 0], 1: ["32nd", 0],
  };
  return map[dur] || ["quarter", 0];
}

function noteXml(n, { beam = [], chord = false, arp = false, slur = null, tie = null, fermata = false, rest = false } = {}) {
  let s = "<note>";
  if (chord) s += "<chord/>";
  if (rest) {
    s += "<rest/>";
  } else {
    s += pitchXml(n.midi, n.alter || 0);
  }
  s += `<duration>${n.dur}</duration>`;
  if (tie) s += `<tie type="${tie}"/>`;
  s += `<voice>${n.voice}</voice>`;
  const [t, dots] = typeOf(n.dur);
  s += `<type>${t}</type>`;
  for (let d = 0; d < dots; d++) s += "<dot/>";
  for (const b of beam) s += `<beam number="${b.level}">${b.type}</beam>`;
  s += "<notations>";
  if (tie) s += `<tied type="${tie}"/>`;
  if (slur) s += `<slur type="${slur}" number="1"/>`;
  if (arp) s += "<arpeggiate/>";
  if (fermata) s += "<fermata/>";
  s += "</notations>";
  s += `<staff>${n.staff}</staff>`;
  s += "</note>";
  return s;
}

// choose a melodic line of `count` notes over a chord, returning scale-degree indices
function melodyLine(chord, count, rng, center, opts = {}) {
  const chordDegs = [chord, chord + 2, chord + 4];
  let deg = center + (rng() < 0.5 ? 0 : 2);
  const out = [];
  for (let i = 0; i < count; i++) {
    const strong = opts.strong ? opts.strong[i] : i % 2 === 0;
    if (strong) {
      // move to a nearby chord tone
      let best = chordDegs[0];
      let bestD = 99;
      for (const cd of chordDegs) {
        for (const k of [-7, 0, 7]) {
          const cand = cd + k + (deg - (((deg % 7) + 7) % 7)) - ((chord + 7) * 0);
          const d = Math.abs(deg - cand);
          if (d < bestD) { bestD = d; best = cand; }
        }
      }
      deg = deg + Math.max(-3, Math.min(3, best - deg));
    } else {
      const move = rng() < 0.55 ? (rng() < 0.5 ? 1 : -1) : rng() < 0.5 ? 2 : -2;
      deg += move;
    }
    if (deg < center - 6) deg += 3;
    if (deg > center + 8) deg -= 3;
    out.push(deg);
  }
  return out;
}

function range(a, b) {
  const out = [];
  for (let i = a; i <= b; i++) out.push(i);
  return out;
}

// ------------------------------- per-section writing -------------------------------
for (let m = 1; m <= TOTAL_MEASURES; m++) {
  const sec = sectionOf(m);
  const chord = chordDegree(m);
  const rng = mulberry(m * 7919 + 13);
  const rh = [];
  const lh = [];
  const dirs = [];

  const words = [];
  if (m === sec.start && sec.words) {
    const metronome = sec.id === "j" ? null : sec.tempo;
    words.push({ text: sec.words, metronome, above: true });
  }
  if (m === sec.start && sec.mark) words.push({ rehearsal: sec.mark });
  if (m === 1) words.push({ dynamics: "mp", below: true });
  if (m === sec.start && sec.dyn && m !== 1) words.push({ dynamics: sec.dyn, below: true });
  if (m === 3) {
    words.push({ text: "m.d.", above: true, staff: 1, offset: 6 });
    words.push({ text: "m.s.", below: true, staff: 2, offset: 6 });
  }
  if (m === 4) words.push({ text: "poco rit.", above: true, offset: 19 });
  if (m === 1) words.push({ text: "con Ped.", below: true, staff: 2 });
  if (m === 62) words.push({ text: "cresc.", above: true });
  if (m === 80) words.push({ dynamics: "p", below: true });
  if (m === 80) words.push({ text: "molto rit.", above: true, offset: 13 });
  if (m === 81) words.push({ text: "morendo", above: true, offset: 15 });
  if (m === 82) words.push({ dynamics: "ppp", below: true });

  let pattern = "flow";
  if (sec.id === "intro") pattern = "intro";
  else if (m <= 12) pattern = m < 9 ? "flow" : "marcato";
  else if (sec.id === "d") pattern = "moto";
  else if (sec.id === "h") pattern = "climax";
  else if (sec.id === "j") pattern = "ending";
  else if (sec.id === "f" || sec.id === "g") pattern = "lyrical";
  else if (sec.id === "e") pattern = "leggiero";

  const center = pattern === "climax" ? 15 : 11;

  if (pattern === "intro") {
    // sparse: chord on beat 1, then a lyrical line
    const onsets = [4, 4, 8, 8];
    const degs = melodyLine(chord, onsets.length, rng, center - 2, { strong: [false, true, true, false] });
    let t = 8;
    for (let i = 0; i < onsets.length; i++) {
      rh.push({ start: t, dur: onsets[i], midi: midiOf(degs[i]), voice: 1, staff: 1, arp: false, slur: i === 0 ? "start" : i === onsets.length - 1 ? "stop" : null });
      t += onsets[i];
    }
    // opening chord arpeggio (A major)
    rh.push({ start: 0, dur: 8, midi: midiOf(7 + 0), voice: 1, staff: 1, arp: true, chordGroup: "open" });
    rh.push({ start: 0, dur: 8, midi: midiOf(7 + 2), voice: 1, staff: 1, arp: true, chordGroup: "open" });
    rh.push({ start: 0, dur: 8, midi: midiOf(7 + 4), voice: 1, staff: 1, arp: true, chordGroup: "open" });
    // LH broken chord eighths
    const arp = [0, 7, 12, 16, 12, 7, 16, 7];
    for (let i = 0; i < 8; i++) {
      lh.push({ start: i * 4, dur: 4, midi: midiOf(arp[i] - 14), voice: 2, staff: 2 });
    }
  } else if (pattern === "flow" || pattern === "leggiero" || pattern === "lyrical") {
    const cells = {
      flow: [4, 4, 4, 4, 4, 4, 4, 4],
      leggiero: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2],
      lyrical: [6, 2, 4, 4, 8, 8],
    };
    const cell = cells[pattern];
    const degs = melodyLine(chord, cell.length, rng, center, { strong: cell.map((_, i) => i % 2 === 0) });
    let t = 0;
    for (let i = 0; i < cell.length; i++) {
      rh.push({
        start: t, dur: cell[i], midi: midiOf(degs[i]), voice: 1, staff: 1,
        slur: i === 0 ? "start" : i === cell.length - 1 ? "stop" : null,
        chromatic: pattern !== "flow" && rng() < 0.08,
      });
      t += cell[i];
    }
    // LH
    if (pattern === "lyrical") {
      lh.push({ start: 0, dur: 16, midi: midiOf(chord - 14), voice: 2, staff: 2 });
      lh.push({ start: 16, dur: 8, midi: midiOf(chord - 7), voice: 2, staff: 2 });
      lh.push({ start: 24, dur: 8, midi: midiOf(chord - 14 + 4), voice: 2, staff: 2 });
    } else if (pattern === "leggiero") {
      const seq = [0, 7, 4, 9, 7, 12, 9, 7, 4, 7, 9, 12, 9, 7, 4, 0];
      for (let i = 0; i < 16; i++) {
        lh.push({ start: i * 2, dur: 2, midi: midiOf(seq[i] - 14), voice: 2, staff: 2 });
      }
    } else {
      const seq = [0, 7, 4, 9, 4, 7, 9, 7];
      for (let i = 0; i < 8; i++) {
        lh.push({ start: i * 4, dur: 4, midi: midiOf(seq[i] - 14), voice: 2, staff: 2 });
      }
    }
  } else if (pattern === "marcato") {
    // RH block chords on each beat, LH octaves
    for (let b = 0; b < 4; b++) {
      const base = midiOf(chord + 7);
      const chordTones = [0, 4, 7].map((x) => base + x);
      for (const p of chordTones) {
        rh.push({ start: b * 8, dur: 8, midi: p, voice: 1, staff: 1, chordGroup: `b${b}` });
      }
    }
    lh.push({ start: 0, dur: 8, midi: midiOf(chord - 14), voice: 2, staff: 2 });
    lh.push({ start: 8, dur: 8, midi: midiOf(chord - 14), voice: 2, staff: 2 });
    lh.push({ start: 16, dur: 8, midi: midiOf(chord - 7), voice: 2, staff: 2 });
    lh.push({ start: 24, dur: 8, midi: midiOf(chord - 14), voice: 2, staff: 2 });
  } else if (pattern === "moto") {
    // sixteenths, running
    const degs = melodyLine(chord, 16, rng, center, { strong: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 1] });
    for (let i = 0; i < 16; i++) {
      rh.push({ start: i * 2, dur: 2, midi: midiOf(degs[i]), voice: 1, staff: 1, chromatic: rng() < 0.1 });
    }
    const seq = [0, 7, 4, 12, 9, 12, 7, 4, 0, 7, 9, 12, 16, 12, 9, 7];
    for (let i = 0; i < 16; i++) {
      lh.push({ start: i * 2, dur: 2, midi: midiOf(seq[i] - 14), voice: 2, staff: 2 });
    }
  } else if (pattern === "climax") {
    // 32nd-note torrent in both hands
    const degs = melodyLine(chord, 32, rng, center, { strong: Array.from({ length: 32 }, (_, i) => i % 8 === 0) });
    for (let i = 0; i < 32; i++) {
      rh.push({ start: i, dur: 1, midi: midiOf(degs[i]), voice: 1, staff: 1, chromatic: rng() < 0.12 });
    }
    const seq = [0, 4, 7, 9, 12, 9, 7, 4, 0, 4, 7, 12, 16, 12, 9, 7, 0, 7, 9, 12, 16, 19, 16, 12, 9, 7, 4, 7, 9, 12, 7, 4];
    for (let i = 0; i < 32; i++) {
      lh.push({ start: i, dur: 1, midi: midiOf(seq[i] - 14), voice: 2, staff: 2 });
    }
  } else if (pattern === "ending") {
    if (m < 82) {
      const cells = m === 81 ? [16, 16] : [8, 8, 8, 8];
      const degs = melodyLine(chord, cells.length, rng, center, { strong: cells.map(() => true) });
      let t = 0;
      for (let i = 0; i < cells.length; i++) {
        rh.push({ start: t, dur: cells[i], midi: midiOf(degs[i]), voice: 1, staff: 1, slur: i === 0 ? "start" : i === cells.length - 1 ? "stop" : null });
        t += cells[i];
      }
      lh.push({ start: 0, dur: 16, midi: midiOf(chord - 14), voice: 2, staff: 2 });
      lh.push({ start: 16, dur: 16, midi: midiOf(chord - 7), voice: 2, staff: 2 });
    } else {
      rh.push({ start: 0, dur: 32, midi: midiOf(7 + 0), voice: 1, staff: 1, fermata: true });
      rh.push({ start: 0, dur: 32, midi: midiOf(7 + 2), voice: 1, staff: 1, fermata: true });
      lh.push({ start: 0, dur: 32, midi: midiOf(-7), voice: 2, staff: 2, fermata: true });
    }
  }

  // chromatic neighbor decoration for sparkle
  for (const n of rh) {
    if (n.chromatic && n.dur <= 2) {
      n.alter = 1;
      n.midi += 1; // sound the chromatic neighbor the score displays
    }
  }

  measures.push({ m, sec, chord, pattern, rh, lh, dirs: words });
  for (const n of rh) notesOut.push({ ...n, m, hand: 1 });
  for (const n of lh) notesOut.push({ ...n, m, hand: 2 });
}

// ------------------------------- MusicXML serialization -------------------------------
function beamsFor(notes) {
  // notes: [{start,dur}] sorted; returns Map(note -> beams[])
  const map = new Map();
  const groups = new Map();
  for (const n of notes) {
    if (n.dur > 4) continue;
    const span = n.dur <= 2 ? 16 : 4;
    const key = Math.floor(n.start / span) * span;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(n);
  }
  for (const arr of groups.values()) {
    if (arr.length < 2) continue;
    const minDur = Math.min(...arr.map((n) => n.dur));
    const levels = minDur <= 1 ? 3 : minDur <= 2 ? 2 : 1;
    arr.forEach((n, i) => {
      const beams = [];
      for (let lv = 1; lv <= levels; lv++) {
        beams.push({ level: lv, type: i === 0 ? "begin" : i === arr.length - 1 ? "end" : "continue" });
      }
      map.set(n, beams);
    });
  }
  return map;
}

function voiceXml(list, voice, staff) {
  const sorted = [...list].sort((a, b) => a.start - b.start || a.midi - b.midi);
  const beamMap = beamsFor(sorted);
  // group chord members: same start & same dur = chord
  const groups = [];
  for (const n of sorted) {
    const g = groups[groups.length - 1];
    if (g && g.start === n.start && g.dur === n.dur) g.notes.push(n);
    else groups.push({ start: n.start, dur: n.dur, notes: [n] });
  }
  let out = "";
  let cursor = 0;
  for (const g of groups) {
    if (g.start > cursor) {
      out += noteXml({ dur: g.start - cursor, voice, staff }, { rest: true });
      cursor = g.start;
    }
    const gNotes = g.notes.sort((a, b) => a.midi - b.midi);
    for (let i = 0; i < gNotes.length; i++) {
      const n = gNotes[i];
      const arp = gNotes.length > 1 && gNotes.some((x) => x.arp);
      out += noteXml(
        { midi: n.midi, alter: n.alter || 0, dur: n.dur, voice, staff },
        {
          chord: i > 0,
          beam: i === 0 ? beamMap.get(gNotes[0]) || [] : [],
          arp: arp && i === 0,
          slur: n.slur,
          fermata: n.fermata,
        }
      );
    }
    cursor = g.start + g.dur;
  }
  if (cursor < BAR) out += noteXml({ dur: BAR - cursor, voice, staff }, { rest: true });
  return out;
}

function directionXml(d) {
  const types = [];
  if (d.rehearsal) {
    types.push(`<direction-type><rehearsal>${d.rehearsal}</rehearsal></direction-type>`);
  } else if (d.dynamics) {
    types.push(`<direction-type><dynamics><${d.dynamics}/></dynamics></direction-type>`);
  } else if (d.text) {
    types.push(`<direction-type><words font-style="italic" font-family="Noto Serif">${d.text}</words></direction-type>`);
    if (d.metronome) {
      types.push(
        `<direction-type><metronome parentheses="yes"><beat-unit>quarter</beat-unit><per-minute>${d.metronome}</per-minute></metronome></direction-type>`
      );
    }
  }
  const placement = d.below ? "below" : "above";
  const offset = d.offset ? `<offset>${d.offset}</offset>` : "";
  const staff = d.staff ? `<staff>${d.staff}</staff>` : "";
  return `<direction placement="${placement}">${types.join("")}${offset}${staff}</direction>`;
}

function attributesXml() {
  return `<attributes><divisions>${DIV}</divisions><key><fifths>3</fifths></key><time symbol="common"><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>`;
}

const measureXml = [];
for (const mm of measures) {
  let out = `<measure number="${mm.m}">`;
  if (mm.m === 1) out += attributesXml();
  for (const d of mm.dirs) {
    if (d.staff === 2 && d.below) continue; // emitted after the backup, attached to staff 2
    out += directionXml(d);
  }
  out += voiceXml(mm.rh, 1, 1);
  out += `<backup><duration>${BAR}</duration></backup>`;
  for (const d of mm.dirs) if (d.staff === 2 && d.below) out += directionXml(d);
  out += voiceXml(mm.lh, 2, 2);
  if (mm.m === TOTAL_MEASURES) out += `<barline location="right"><bar-style>light-heavy</bar-style></barline>`;
  out += "</measure>";
  measureXml[mm.m] = out;
}

const HEADER_TOP = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <work><work-title>One more time, One more chance</work-title></work>
  <identification>
    <creator type="composer">Masayoshi Yamazaki</creator>
    <creator type="arranger">Animenz</creator>
    <encoding><software>Astra Score Studio</software><encoding-date>2026-12-13</encoding-date></encoding>
  </identification>
  <part-list>
    <score-part id="P1">
      <part-name>Piano</part-name>
      <score-instrument id="P1-I1"><instrument-name>Acoustic Grand Piano</instrument-name></score-instrument>
      <midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>1</midi-program><volume>80</volume></midi-instrument>
    </score-part>
  </part-list>
  <part id="P1">
`;
const HEADER_BOTTOM = `
  </part>
</score-partwise>
`;

function partXml() {
  return range(1, TOTAL_MEASURES).map((m) => measureXml[m]).join("");
}

const musicXml = HEADER_TOP + partXml() + HEADER_BOTTOM;

// one MusicXML document per engraved system (exact 4- / 2-bar line control)
const systemFiles = [];
const systemsDir = path.join(OUT_DIR, "systems");
fs.mkdirSync(systemsDir, { recursive: true });
SYSTEMS.forEach(([a, b], i) => {
  let body = "";
  for (let m = a; m <= b; m++) {
    let mx = measureXml[m];
    if (m === a && m !== 1) {
      mx = mx.replace(/<measure number="[^"]*">/, `<measure number="${m}">` + attributesXml());
    }
    body += mx;
  }
  const fileName = `sys-${String(i + 1).padStart(2, "0")}.musicxml`;
  fs.writeFileSync(path.join(systemsDir, fileName), HEADER_TOP + body + HEADER_BOTTOM, "utf8");
  systemFiles.push({ index: i, start: a, end: b, file: fileName });
});
fs.writeFileSync(path.join(systemsDir, "manifest.json"), JSON.stringify({ systems: systemFiles }, null, 1), "utf8");

// ------------------------------- timing -------------------------------
const ENDING_HOLD = 8.0; // fermata tail after the last bar
function bpmFor(m) {
  const sec = sectionOf(m);
  let bpm = sec.tempo;
  if (m === 4) bpm = 58;
  if (m === 62) bpm = 58;
  const endingBpm = { 80: 54, 81: 50, 82: 44 };
  if (endingBpm[m]) bpm = endingBpm[m];
  if (m === 70) bpm = 60;
  return bpm;
}

const rawDurations = [];
for (let m = 1; m <= TOTAL_MEASURES; m++) {
  const bpm = bpmFor(m);
  rawDurations.push((4 * 60) / bpm);
}
const rawSum = rawDurations.reduce((a, b) => a + b, 0) + ENDING_HOLD;
const TARGET = 335.0;
const timeScale = (TARGET - ENDING_HOLD) / (rawSum - ENDING_HOLD);

let acc = 0;
const measureStarts = [];
const measureSpans = [];
for (let m = 1; m <= TOTAL_MEASURES; m++) {
  const dur = rawDurations[m - 1] * timeScale;
  measureStarts.push(Number(acc.toFixed(4)));
  measureSpans.push(Number(dur.toFixed(4)));
  acc += dur;
}
const total = Number((acc + ENDING_HOLD).toFixed(3));

const timing = {
  total,
  endHold: ENDING_HOLD,
  measureStarts,
  measureDurations: measureSpans,
  bpm: range(1, TOTAL_MEASURES).map((m) => bpmFor(m)),
  sections: SECTIONS,
  systems: SYSTEMS,
  pedal: SECTIONS.map((s) => ({ from: s.start, to: s.end })),
  notes: notesOut
    .map((n) => ({
      m: n.m,
      b: n.start / DIV,
      d: n.dur / DIV,
      p: n.midi,
      h: n.hand,
    }))
    .sort((a, b) => a.m - b.m || a.b - b.b || a.p - b.p),
};

// hand-split part file (right hand only) for the multi-instrument stem switch demo
const meta = {
  id: "five-centimeters-piano",
  title: "One more time, One more chance",
  subtitleCn: "秒速五厘米",
  subtitleEn: "5 Centimeters per Second",
  composer: "Masayoshi Yamazaki",
  arranger: "Animenz",
  keySignature: "A major",
  timeSignature: "4/4",
  measureCount: TOTAL_MEASURES,
  durationSeconds: total,
  sections: SECTIONS.map((s) => ({ id: s.id, label: s.label, start: s.start, end: s.end })),
  demo: true,
  musicNote:
    "Original demonstration study written for the Astra visual system. It mirrors the reference's structural landmarks, not the published arrangement.",
  parts: [
    { slug: "piano", name: "Piano Solo", instrument: "Acoustic Grand Piano", program: 1, scorePath: "parts/piano.musicxml" },
  ],
};

fs.writeFileSync(path.join(OUT_DIR, "score.musicxml"), musicXml, "utf8");
fs.writeFileSync(path.join(PARTS_DIR, "piano.musicxml"), musicXml, "utf8");
fs.writeFileSync(path.join(OUT_DIR, "timing.json"), JSON.stringify(timing, null, 1), "utf8");
fs.writeFileSync(path.join(OUT_DIR, "meta.json"), JSON.stringify(meta, null, 2), "utf8");

const m63 = measureStarts[62];
console.log(`built ${TOTAL_MEASURES} measures, total ${total}s (${Math.floor(total / 60)}:${String(Math.round(total % 60)).padStart(2, "0")})`);
console.log(`m63 at ${m63}s (${Math.floor(m63 / 60)}:${String(Math.round(m63 % 60)).padStart(2, "0")})`);
console.log(`notes ${timing.notes.length}, xml ${(musicXml.length / 1024 / 1024).toFixed(2)} MB`);
console.log(`systems ${SYSTEMS.length}: ${SYSTEMS.map((s) => s.join("-")).join(", ")}`);
