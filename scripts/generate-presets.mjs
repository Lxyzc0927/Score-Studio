/**
 * 预置高质量示范曲生成器：
 * 1. public/scores/five-centimeters-piano/   《One more time, One more chance》32 小节精编钢琴独奏（A 大调 4/4）
 * 2. public/scores/five-centimeters-quartet/ 《One more time, One more chance》24 小节室内乐四重奏（钢琴/小提琴/大提琴/长笛）
 *
 * 每首均输出标准 MusicXML 3.1 总谱、所有乐器独立分解谱 parts/<slug>.musicxml、真实延音回放 MIDI 及 meta.json。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { musicXmlToMidiBuffer } from '../server/midi-converter.mjs';
import {
  compileScoreJsonToMusicXml,
  extractStandaloneParts,
  parseMusicXmlMetadata,
  validateMusicXml
} from '../server/musicxml-tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

/* ---------------------------------------------------------------------------
 * 辅助节奏构造函数
 * --------------------------------------------------------------------------- */
const n = (pitch, duration, extra = {}) => ({ pitch, duration, ...extra });
const r = (duration, extra = {}) => ({ rest: true, duration, ...extra });
const arp8 = (pitches) => pitches.map((p) => n(p, 0.5));
const run16 = (pitches) => pitches.map((p) => n(p, 0.25));
const run32 = (pitches) => pitches.map((p) => n(p, 0.125));

/* ===========================================================================
 * 示范曲 1：《One more time, One more chance》（精编多段落钢琴独奏，32 小节）
 * =========================================================================== */
function buildPianoSoloSpec() {
  const measures = [];

  // -------------------- 前奏（mm. 1–4）：Dolce, rubato (♩=66), mp, con Ped. --------------------
  measures.push({
    number: 1,
    tempo: 66,
    tempoText: 'Dolce, rubato',
    expression: 'con Ped.',
    dynamic: 'mp',
    pedal: [
      { beat: 0, type: 'start' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'C#5', 'E5'], 1.5, { arpeggiate: true, slur: 'start' }),
      n('B4', 0.5),
      n(['G#4', 'B4', 'E5'], 1.5, { arpeggiate: true }),
      n('C#5', 0.5, { slur: 'stop' })
    ],
    lh: arp8(['A2', 'E3', 'A3', 'C#4', 'G#2', 'E3', 'B3', 'E4'])
  });

  measures.push({
    number: 2,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'C#5', 'F#5'], 1.5, { arpeggiate: true, slur: 'start' }),
      n('E5', 0.5),
      n(['A4', 'D5', 'F#5'], 1.5, { arpeggiate: true }),
      n('E5', 0.5, { slur: 'stop' })
    ],
    lh: arp8(['F#2', 'C#3', 'F#3', 'A3', 'D2', 'A2', 'D3', 'F#3'])
  });

  measures.push({
    number: 3,
    expression: 'm.d. / m.s. leggiero',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n('C#6', 0.5, { slur: 'start' }),
      n('B5', 0.5),
      n('A5', 0.5),
      n('E5', 0.5),
      n(['B4', 'D5', 'F#5'], 1, { arpeggiate: true }),
      n(['A4', 'C#5', 'E5'], 1, { slur: 'stop' })
    ],
    lh: [
      ...arp8(['C#2', 'G#2', 'C#3', 'E3']),
      n(['B2', 'F#3'], 1),
      n(['E2', 'B2', 'E3'], 1)
    ]
  });

  measures.push({
    number: 4,
    tempo: 60,
    tempoText: 'poco rit.',
    dynamic: 'p',
    wedge: 'diminuendo',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 3.75, type: 'stop' }
    ],
    rh: [
      n(['G#4', 'B4', 'D5'], 1.5, { arpeggiate: true, slur: 'start' }),
      n('C#5', 0.5),
      n(['G#4', 'B4', 'E5'], 2, { slur: 'stop' })
    ],
    lh: [
      n('E2', 0.5),
      n('B2', 0.5),
      n('E3', 0.5),
      n('G#3', 0.5),
      n(['E2', 'B2', 'G#3'], 2)
    ]
  });

  // -------------------- A段（主歌，mm. 5–12）：[A] cantabile (♩=64), p --------------------
  measures.push({
    number: 5,
    rehearsal: 'A',
    tempo: 64,
    tempoText: 'cantabile',
    dynamic: 'p',
    pedal: [{ beat: 0, type: 'start' }],
    rh: [
      r(0.5),
      n('C#5', 0.5, { slur: 'start' }),
      n('E5', 0.5),
      n('E5', 0.5),
      n('F#5', 1),
      n('E5', 0.5),
      n('C#5', 0.5, { slur: 'stop' })
    ],
    lh: arp8(['A2', 'E3', 'A3', 'B3', 'C#4', 'A3', 'E3', 'A3'])
  });

  measures.push({
    number: 6,
    pedal: [{ beat: 0, type: 'change' }],
    rh: [
      n('B4', 1.5, { slur: 'start' }),
      n('C#5', 0.5),
      n('B4', 1),
      n('G#4', 1, { slur: 'stop' })
    ],
    lh: arp8(['G#2', 'E3', 'G#3', 'B3', 'E4', 'B3', 'G#3', 'E3'])
  });

  measures.push({
    number: 7,
    pedal: [{ beat: 0, type: 'change' }],
    rh: [
      r(0.5),
      n('A4', 0.5, { slur: 'start' }),
      n('C#5', 0.5),
      n('C#5', 0.5),
      n('E5', 1),
      n('C#5', 0.5),
      n('B4', 0.5, { slur: 'stop' })
    ],
    lh: arp8(['F#2', 'C#3', 'F#3', 'A3', 'C#4', 'A3', 'F#3', 'C#3'])
  });

  measures.push({
    number: 8,
    pedal: [{ beat: 0, type: 'change' }],
    rh: [
      n('G#4', 1.5, { slur: 'start' }),
      n('A4', 0.5),
      n('B4', 2, { slur: 'stop' })
    ],
    lh: arp8(['C#2', 'G#2', 'C#3', 'E3', 'G#3', 'E3', 'C#3', 'G#2'])
  });

  measures.push({
    number: 9,
    dynamic: 'mp',
    pedal: [{ beat: 0, type: 'change' }],
    rh: [
      r(0.5),
      n('F#4', 0.5, { slur: 'start' }),
      n('A4', 0.5),
      n('D5', 0.5),
      n(['A4', 'F#5'], 1),
      n('E5', 0.5),
      n('D5', 0.5, { slur: 'stop' })
    ],
    lh: arp8(['D2', 'A2', 'D3', 'F#3', 'A3', 'F#3', 'D3', 'A2'])
  });

  measures.push({
    number: 10,
    pedal: [{ beat: 0, type: 'change' }],
    rh: [
      n(['A4', 'C#5'], 1.5, { slur: 'start' }),
      n('B4', 0.5),
      n(['E4', 'A4'], 2, { slur: 'stop' })
    ],
    lh: arp8(['C#2', 'A2', 'E3', 'A3', 'C#4', 'A3', 'E3', 'A2'])
  });

  measures.push({
    number: 11,
    wedge: 'crescendo',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['F#4', 'B4'], 1, { slur: 'start' }),
      n(['A4', 'D5'], 1),
      n(['A4', 'C#5'], 1),
      n(['G#4', 'B4'], 1, { slur: 'stop' })
    ],
    lh: arp8(['B1', 'F#2', 'B2', 'D3', 'E2', 'B2', 'E3', 'G#3'])
  });

  measures.push({
    number: 12,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 3.75, type: 'stop' }
    ],
    rh: [
      n(['G#4', 'B4', 'E5'], 2, { arpeggiate: true, slur: 'start' }),
      n('C#5', 0.5),
      n('D5', 0.5),
      n('E5', 0.5),
      n('F#5', 0.5, { slur: 'stop' })
    ],
    lh: [
      ...arp8(['E2', 'B2', 'E3', 'G#3']),
      n(['E2', 'B2', 'D3', 'G#3'], 2)
    ]
  });

  // -------------------- B段（副歌，mm. 13–20）：[B] melodia ben marcata (♩=66), mf -> f --------------------
  measures.push({
    number: 13,
    rehearsal: 'B',
    tempo: 66,
    tempoText: 'melodia ben marcata',
    dynamic: 'mf',
    pedal: [
      { beat: 0, type: 'start' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'C#5', 'A5'], 1.5, { accent: true, slur: 'start' }),
      n(['G#4', 'G#5'], 0.5),
      n(['A4', 'C#5', 'A5'], 1),
      n(['B4', 'E5', 'B5'], 1, { slur: 'stop' })
    ],
    lh: [
      n(['A1', 'A2'], 0.5),
      n('E3', 0.5),
      n(['A3', 'C#4'], 1),
      n(['E2', 'E3'], 0.5),
      n('B3', 0.5),
      n(['E4', 'G#4'], 1)
    ]
  });

  measures.push({
    number: 14,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['C#5', 'E5', 'C#6'], 1.5, { accent: true, slur: 'start' }),
      n(['B4', 'B5'], 0.5),
      n(['A4', 'C#5', 'A5'], 1),
      n(['F#4', 'C#5', 'F#5'], 1, { slur: 'stop' })
    ],
    lh: [
      n(['F#1', 'F#2'], 0.5),
      n('C#3', 0.5),
      n(['F#3', 'A3'], 1),
      n(['C#2', 'C#3'], 0.5),
      n('G#3', 0.5),
      n(['C#4', 'E4'], 1)
    ]
  });

  measures.push({
    number: 15,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['F#4', 'A4', 'D5', 'F#5'], 1.5, { arpeggiate: true, slur: 'start' }),
      n(['E4', 'E5'], 0.5),
      n(['A4', 'D5', 'F#5'], 1),
      n(['A4', 'C#5', 'E5'], 1, { slur: 'stop' })
    ],
    lh: arp8(['D2', 'A2', 'D3', 'F#3', 'C#2', 'A2', 'C#3', 'E3'])
  });

  measures.push({
    number: 16,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['F#4', 'B4', 'D5'], 1.5, { slur: 'start' }),
      n(['A4', 'C#5'], 0.5),
      n(['G#4', 'B4', 'E5'], 2, { slur: 'stop' })
    ],
    lh: arp8(['B1', 'F#2', 'B2', 'D3', 'E2', 'B2', 'E3', 'G#3'])
  });

  measures.push({
    number: 17,
    dynamic: 'f',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['C#5', 'E5', 'A5', 'C#6'], 1.5, { accent: true, arpeggiate: true, slur: 'start' }),
      n(['B4', 'B5'], 0.5),
      n(['A4', 'E5', 'A5'], 1),
      n(['G#4', 'E5', 'G#5'], 1, { slur: 'stop' })
    ],
    lh: [
      n(['A1', 'A2'], 0.5),
      n('E3', 0.5),
      n('A3', 0.5),
      n('C#4', 0.5),
      n(['G#1', 'G#2'], 0.5),
      n('E3', 0.5),
      n('B3', 0.5),
      n('E4', 0.5)
    ]
  });

  measures.push({
    number: 18,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'C#5', 'F#5', 'A5'], 1.5, { accent: true, slur: 'start' }),
      n(['G#4', 'G#5'], 0.5),
      n(['F#4', 'C#5', 'F#5'], 1),
      n(['E4', 'B4', 'E5'], 1, { slur: 'stop' })
    ],
    lh: arp8(['F#1', 'C#2', 'F#2', 'A2', 'C#2', 'G#2', 'C#3', 'E3'])
  });

  measures.push({
    number: 19,
    wedge: 'crescendo',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'D5', 'F#5', 'A5'], 1, { accent: true }),
      n(['B4', 'D5', 'G#5', 'B5'], 1),
      n(['C#5', 'E5', 'A5', 'C#6'], 1),
      n(['B4', 'E5', 'G#5', 'B5'], 1)
    ],
    lh: arp8(['D2', 'A2', 'D3', 'F#3', 'E2', 'B2', 'E3', 'G#3'])
  });

  measures.push({
    number: 20,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 3.75, type: 'stop' }
    ],
    rh: [
      n(['A4', 'C#5', 'E5', 'A5'], 2, { accent: true, arpeggiate: true }),
      ...run16(['A4', 'B4', 'C#5', 'E5', 'F#5', 'G#5', 'A5', 'B5'])
    ],
    lh: [
      n(['A1', 'E2', 'A2'], 2),
      n(['E2', 'B2', 'E3', 'G#3'], 2)
    ]
  });

  // -------------------- H段（高潮密集跑动，mm. 21–28）：[H] con slancio -> maestoso, f -> ff --------------------
  measures.push({
    number: 21,
    rehearsal: 'H',
    tempo: 62,
    tempoText: 'con slancio',
    dynamic: 'f',
    pedal: [
      { beat: 0, type: 'start' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['C#5', 'E5', 'A5', 'C#6'], 0.5, { accent: true }),
      ...run16(['A5', 'E5', 'C#5', 'A5', 'E5', 'C#5']),
      n(['B4', 'E5', 'G#5', 'B5'], 0.5, { accent: true }),
      ...run16(['G#5', 'E5', 'B4', 'G#5', 'E5', 'B4'])
    ],
    lh: [
      ...run16(['A1', 'E2', 'A2', 'C#3', 'E3', 'A3', 'C#4', 'E4']),
      ...run16(['G#1', 'E2', 'G#2', 'B2', 'E3', 'G#3', 'B3', 'E4'])
    ]
  });

  measures.push({
    number: 22,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'C#5', 'F#5', 'A5'], 0.5, { accent: true }),
      ...run16(['F#5', 'C#5', 'A4', 'F#5', 'C#5', 'A4']),
      n(['A4', 'D5', 'F#5', 'A5'], 0.5, { accent: true }),
      ...run16(['F#5', 'D5', 'A4', 'A5', 'F#5', 'D5'])
    ],
    lh: [
      ...run16(['F#1', 'C#2', 'F#2', 'A2', 'C#3', 'F#3', 'A3', 'C#4']),
      ...run16(['D1', 'A1', 'D2', 'F#2', 'A2', 'D3', 'F#3', 'A3'])
    ]
  });

  measures.push({
    number: 23,
    dynamic: 'ff',
    expression: 'appassionato',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['E5', 'A5', 'C#6', 'E6'], 0.5, { accent: true }),
      ...run32(['C#6', 'B5', 'A5', 'G#5', 'F#5', 'E5', 'D5', 'C#5', 'D5', 'E5', 'F#5', 'G#5']),
      n(['D5', 'F#5', 'B5', 'D6'], 0.5, { accent: true }),
      ...run32(['B5', 'A5', 'G#5', 'F#5', 'E5', 'D5', 'C#5', 'B4', 'C#5', 'D5', 'E5', 'F#5'])
    ],
    lh: [
      ...run16(['C#2', 'G#2', 'C#3', 'E3', 'G#3', 'C#4', 'E4', 'G#4']),
      ...run16(['B1', 'F#2', 'B2', 'D3', 'F#3', 'B3', 'D4', 'F#4'])
    ]
  });

  measures.push({
    number: 24,
    tempo: 60,
    tempoText: 'maestoso',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['G#4', 'B4', 'E5', 'G#5'], 0.5, { accent: true }),
      ...run32(['B5', 'G#5', 'E5', 'B4', 'E5', 'G#5', 'B5', 'E6', 'D6', 'C#6', 'B5', 'A5']),
      n(['G#5', 'B5', 'E6'], 1, { accent: true }),
      ...run16(['E5', 'G#5', 'B5', 'E6'])
    ],
    lh: [
      ...run16(['E1', 'B1', 'E2', 'G#2', 'B2', 'E3', 'G#3', 'B3']),
      ...run16(['E2', 'B2', 'D3', 'G#3', 'B3', 'D4', 'E4', 'G#4'])
    ]
  });

  measures.push({
    number: 25,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'C#5', 'E5', 'A5'], 0.5, { accent: true }),
      ...run16(['C#6', 'A5', 'E5', 'C#5', 'E5', 'A5']),
      n(['G#4', 'B4', 'E5', 'G#5'], 0.5, { accent: true }),
      ...run16(['B5', 'G#5', 'E5', 'B4', 'E5', 'G#5'])
    ],
    lh: [
      ...run16(['A1', 'E2', 'A2', 'C#3', 'E3', 'A3', 'C#4', 'E4']),
      ...run16(['G#1', 'E2', 'G#2', 'B2', 'E3', 'G#3', 'B3', 'E4'])
    ]
  });

  measures.push({
    number: 26,
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['F#4', 'A4', 'C#5', 'F#5'], 0.5, { accent: true }),
      ...run16(['A5', 'F#5', 'C#5', 'A4', 'C#5', 'F#5']),
      n(['F#4', 'A4', 'D5', 'F#5'], 0.5, { accent: true }),
      ...run16(['A5', 'F#5', 'D5', 'A4', 'D5', 'F#5'])
    ],
    lh: [
      ...run16(['F#1', 'C#2', 'F#2', 'A2', 'C#3', 'F#3', 'A3', 'C#4']),
      ...run16(['D1', 'A1', 'D2', 'F#2', 'A2', 'D3', 'F#3', 'A3'])
    ]
  });

  measures.push({
    number: 27,
    dynamic: 'f',
    wedge: 'diminuendo',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      ...run16(['E5', 'C#5', 'A4', 'E4', 'A4', 'C#5', 'E5', 'A5']),
      ...run16(['D5', 'B4', 'F#4', 'D4', 'F#4', 'B4', 'D5', 'F#5'])
    ],
    lh: [
      ...arp8(['C#2', 'A2', 'C#3', 'E3']),
      ...arp8(['B1', 'F#2', 'B2', 'D3'])
    ]
  });

  measures.push({
    number: 28,
    tempo: 58,
    tempoText: 'rallentando',
    dynamic: 'mf',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 3.75, type: 'stop' }
    ],
    rh: [
      n(['G#4', 'B4', 'E5'], 1.5, { arpeggiate: true, slur: 'start' }),
      n('D5', 0.5),
      n(['G#4', 'B4', 'C#5'], 1),
      n(['G#4', 'B4'], 1, { slur: 'stop' })
    ],
    lh: arp8(['E2', 'B2', 'E3', 'G#3', 'E2', 'B2', 'D3', 'G#3'])
  });

  // -------------------- J段（尾声，mm. 29–32）：[J] come prima -> molto rit. -> morendo -> ppp fermata --------------------
  measures.push({
    number: 29,
    rehearsal: 'J',
    tempo: 56,
    tempoText: 'come prima',
    dynamic: 'mp',
    pedal: [
      { beat: 0, type: 'start' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'C#5', 'E5'], 1.5, { arpeggiate: true, slur: 'start' }),
      n('B4', 0.5),
      n(['G#4', 'B4', 'E5'], 2, { arpeggiate: true, slur: 'stop' })
    ],
    lh: arp8(['A2', 'E3', 'A3', 'C#4', 'G#2', 'E3', 'B3', 'E4'])
  });

  measures.push({
    number: 30,
    dynamic: 'p',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'C#5', 'F#5'], 1.5, { arpeggiate: true, slur: 'start' }),
      n('E5', 0.5),
      n(['A4', 'D5', 'F#5'], 2, { arpeggiate: true, slur: 'stop' })
    ],
    lh: arp8(['F#2', 'C#3', 'F#3', 'A3', 'D2', 'A2', 'D3', 'F#3'])
  });

  measures.push({
    number: 31,
    tempo: 48,
    tempoText: 'molto rit.',
    dynamic: 'pp',
    wedge: 'diminuendo',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 2, type: 'change' }
    ],
    rh: [
      n(['A4', 'C#5', 'E5'], 2, { arpeggiate: true, slur: 'start' }),
      n(['G#4', 'B4', 'D5'], 1),
      n(['G#4', 'B4', 'E5'], 1, { slur: 'stop' })
    ],
    lh: [
      n(['C#2', 'A2', 'E3'], 2),
      n(['E2', 'B2', 'E3'], 2)
    ]
  });

  measures.push({
    number: 32,
    tempo: 40,
    tempoText: 'morendo',
    dynamic: 'ppp',
    barline: 'light-heavy',
    pedal: [
      { beat: 0, type: 'change' },
      { beat: 3.9, type: 'stop' }
    ],
    rh: [
      n(['A4', 'B4', 'C#5', 'E5', 'A5'], 4, { arpeggiate: true, fermata: true })
    ],
    lh: [
      n(['A1', 'E2', 'A2', 'E3'], 4, { arpeggiate: true, fermata: true })
    ]
  });

  return {
    title: 'One more time, One more chance',
    subtitleCn: '秒速五厘米',
    subtitleEn: '5 Centimeters per Second',
    composer: 'Masayoshi Yamazaki',
    arranger: 'Animenz',
    divisions: 8,
    key: { fifths: 3, mode: 'major' },
    time: { beats: 4, beatType: 4 },
    tempo: 66,
    sections: [
      { name: '前奏', startMeasure: 1, endMeasure: 4 },
      { name: 'A段', rehearsal: 'A', startMeasure: 5, endMeasure: 12 },
      { name: 'B段', rehearsal: 'B', startMeasure: 13, endMeasure: 20 },
      { name: 'H段', rehearsal: 'H', startMeasure: 21, endMeasure: 28 },
      { name: 'J段', rehearsal: 'J', startMeasure: 29, endMeasure: 32 }
    ],
    parts: [
      {
        id: 'P1',
        slug: 'piano',
        name: '钢琴',
        gmProgram: 0,
        channel: 0,
        staves: 2,
        clef: 'grand',
        measures
      }
    ]
  };
}

/* ===========================================================================
 * 示范曲 2：《One more time, One more chance（室内乐四重奏版）》（24 小节）
 * 钢琴 (GM 0) + 小提琴 (GM 40) + 大提琴 (GM 42) + 长笛 (GM 73)
 * =========================================================================== */
function buildChamberQuartetSpec() {
  // 24 小节统一和声进行（A 大调）：
  // 前奏 1-4:   A/E | F#m/D | C#m/Bm-E | E7
  // A段 5-12:   A | E/G# | F#m | C#m | D | A/C# | Bm-E | E7
  // B段 13-20:  A-E | F#m-C#m | D-A/C# | Bm-E | A-E | F#m-C#m | D-E | A
  // 尾声 21-24: A-E | F#m-D | A/C#-E | A(add9)
  const pianoMeasures = [];
  const violinMeasures = [];
  const celloMeasures = [];
  const fluteMeasures = [];

  const chordProg = [
    // 前奏 (1..4)
    { lh: ['A2', 'E3', 'A3', 'C#4', 'G#2', 'E3', 'B3', 'E4'], rh: [['A4', 'C#5', 'E5'], ['G#4', 'B4', 'E5']], cel: ['A2', 'G#2'], vln: [r(4)], fl: [r(2), n('E6', 1, { slur: 'start' }), n('C#6', 1, { slur: 'stop' })] },
    { lh: ['F#2', 'C#3', 'F#3', 'A3', 'D2', 'A2', 'D3', 'F#3'], rh: [['A4', 'C#5', 'F#5'], ['A4', 'D5', 'F#5']], cel: ['F#2', 'D2'], vln: [r(2), n('F#5', 1, { slur: 'start' }), n('E5', 1, { slur: 'stop' })], fl: [n('A5', 2, { slur: 'start' }), n('F#5', 2, { slur: 'stop' })] },
    { lh: ['C#2', 'G#2', 'C#3', 'E3', 'B1', 'F#2', 'E2', 'B2'], rh: [['G#4', 'C#5', 'E5'], ['F#4', 'B4', 'D5']], cel: ['C#2', 'B1'], vln: [n('E5', 1.5, { slur: 'start' }), n('D5', 0.5), n('C#5', 1), n('B4', 1, { slur: 'stop' })], fl: [n('G#5', 2), r(2)] },
    { lh: ['E2', 'B2', 'E3', 'G#3', 'E2', 'B2', 'D3', 'G#3'], rh: [['G#4', 'B4', 'D5'], ['G#4', 'B4', 'E5']], cel: ['E2', 'E2'], vln: [n('B4', 3, { slur: 'start' }), r(1)], fl: [r(2), n('B5', 1.5, { slur: 'start' }), n('E5', 0.5, { slur: 'stop' })] },

    // A段 (5..12)
    { lh: ['A2', 'E3', 'A3', 'C#4', 'E4', 'C#4', 'A3', 'E3'], rh: [['A4', 'C#5'], ['E4', 'A4']], cel: ['A2', 'E3'], vln: [r(0.5), n('C#5', 0.5, { slur: 'start' }), n('E5', 0.5), n('E5', 0.5), n('F#5', 1), n('E5', 0.5), n('C#5', 0.5, { slur: 'stop' })], fl: [r(4)] },
    { lh: ['G#2', 'E3', 'G#3', 'B3', 'E4', 'B3', 'G#3', 'E3'], rh: [['G#4', 'B4'], ['E4', 'G#4']], cel: ['G#2', 'B2'], vln: [n('B4', 1.5, { slur: 'start' }), n('C#5', 0.5), n('B4', 1), n('G#4', 1, { slur: 'stop' })], fl: [r(2), n('E6', 1, { slur: 'start' }), n('B5', 1, { slur: 'stop' })] },
    { lh: ['F#2', 'C#3', 'F#3', 'A3', 'C#4', 'A3', 'F#3', 'C#3'], rh: [['F#4', 'A4'], ['A4', 'C#5']], cel: ['F#2', 'C#3'], vln: [r(0.5), n('A4', 0.5, { slur: 'start' }), n('C#5', 0.5), n('C#5', 0.5), n('E5', 1), n('C#5', 0.5), n('B4', 0.5, { slur: 'stop' })], fl: [r(4)] },
    { lh: ['C#2', 'G#2', 'C#3', 'E3', 'G#3', 'E3', 'C#3', 'G#2'], rh: [['G#4', 'C#5'], ['E4', 'G#4']], cel: ['C#2', 'G#2'], vln: [n('G#4', 1.5, { slur: 'start' }), n('A4', 0.5), n('B4', 2, { slur: 'stop' })], fl: [r(1), n('G#5', 1, { slur: 'start' }), n('A5', 1), n('B5', 1, { slur: 'stop' })] },
    { lh: ['D2', 'A2', 'D3', 'F#3', 'A3', 'F#3', 'D3', 'A2'], rh: [['F#4', 'A4', 'D5'], ['F#4', 'A4']], cel: ['D2', 'A2'], vln: [r(0.5), n('F#4', 0.5, { slur: 'start' }), n('A4', 0.5), n('D5', 0.5), n('F#5', 1), n('E5', 0.5), n('D5', 0.5, { slur: 'stop' })], fl: [n('A5', 2, { slur: 'start' }), n('F#5', 2, { slur: 'stop' })] },
    { lh: ['C#2', 'A2', 'E3', 'A3', 'C#4', 'A3', 'E3', 'A2'], rh: [['A4', 'C#5'], ['E4', 'A4']], cel: ['C#2', 'E2'], vln: [n('C#5', 1.5, { slur: 'start' }), n('B4', 0.5), n('A4', 2, { slur: 'stop' })], fl: [n('E5', 2), r(2)] },
    { lh: ['B1', 'F#2', 'B2', 'D3', 'E2', 'B2', 'E3', 'G#3'], rh: [['F#4', 'B4', 'D5'], ['G#4', 'B4']], cel: ['B1', 'E2'], vln: [n('B4', 1, { slur: 'start' }), n('D5', 1), n('C#5', 1), n('B4', 1, { slur: 'stop' })], fl: [n('F#5', 1.5, { slur: 'start' }), n('A5', 0.5), n('G#5', 2, { slur: 'stop' })] },
    { lh: ['E2', 'B2', 'E3', 'G#3', 'E2', 'B2', 'D3', 'G#3'], rh: [['G#4', 'B4', 'E5'], ['G#4', 'D5']], cel: ['E2', 'B2'], vln: [n('E5', 2, { slur: 'start' }), n('C#5', 0.5), n('D5', 0.5), n('E5', 0.5), n('F#5', 0.5, { slur: 'stop' })], fl: [n('B5', 2), n('G#5', 1), n('B5', 1)] },

    // B段 (13..20)
    { lh: ['A1', 'E2', 'A2', 'C#3', 'E2', 'B2', 'E3', 'G#3'], rh: [['A4', 'C#5', 'E5'], ['G#4', 'B4', 'E5']], cel: ['A2', 'G#2'], vln: [n('A5', 1.5, { accent: true, slur: 'start' }), n('G#5', 0.5), n('A5', 1), n('B5', 1, { slur: 'stop' })], fl: [n('C#6', 1.5, { slur: 'start' }), n('B5', 0.5), n('C#6', 1), n('E6', 1, { slur: 'stop' })] },
    { lh: ['F#1', 'C#2', 'F#2', 'A2', 'C#2', 'G#2', 'C#3', 'E3'], rh: [['A4', 'C#5', 'F#5'], ['G#4', 'C#5', 'E5']], cel: ['F#2', 'C#2'], vln: [n('C#6', 1.5, { accent: true, slur: 'start' }), n('B5', 0.5), n('A5', 1), n('F#5', 1, { slur: 'stop' })], fl: [n('F#6', 1.5, { slur: 'start' }), n('E6', 0.5), n('C#6', 1), n('A5', 1, { slur: 'stop' })] },
    { lh: ['D2', 'A2', 'D3', 'F#3', 'C#2', 'A2', 'C#3', 'E3'], rh: [['A4', 'D5', 'F#5'], ['A4', 'C#5', 'E5']], cel: ['D2', 'C#2'], vln: [n('F#5', 1.5, { slur: 'start' }), n('E5', 0.5), n('F#5', 1), n('E5', 1, { slur: 'stop' })], fl: [n('A5', 1.5, { slur: 'start' }), n('B5', 0.5), n('A5', 1), n('C#6', 1, { slur: 'stop' })] },
    { lh: ['B1', 'F#2', 'B2', 'D3', 'E2', 'B2', 'E3', 'G#3'], rh: [['F#4', 'B4', 'D5'], ['G#4', 'B4', 'E5']], cel: ['B1', 'E2'], vln: [n('D5', 1.5, { slur: 'start' }), n('C#5', 0.5), n('B4', 2, { slur: 'stop' })], fl: [n('F#5', 1), n('A5', 1), n('G#5', 2)] },
    { lh: ['A1', 'E2', 'A2', 'C#3', 'G#1', 'E2', 'G#2', 'B2'], rh: [['A4', 'C#5', 'E5'], ['G#4', 'B4', 'E5']], cel: ['A2', 'G#2'], vln: [n('C#6', 1.5, { accent: true, slur: 'start' }), n('B5', 0.5), n('A5', 1), n('G#5', 1, { slur: 'stop' })], fl: [n('E6', 1, { slur: 'start' }), n('C#6', 1), n('B5', 1), n('E6', 1, { slur: 'stop' })] },
    { lh: ['F#1', 'C#2', 'F#2', 'A2', 'C#2', 'G#2', 'C#3', 'E3'], rh: [['A4', 'C#5', 'F#5'], ['G#4', 'C#5', 'E5']], cel: ['F#2', 'C#2'], vln: [n('A5', 1.5, { accent: true, slur: 'start' }), n('G#5', 0.5), n('F#5', 1), n('E5', 1, { slur: 'stop' })], fl: [n('C#6', 2, { slur: 'start' }), n('A5', 1), n('G#5', 1, { slur: 'stop' })] },
    { lh: ['D2', 'A2', 'D3', 'F#3', 'E2', 'B2', 'E3', 'G#3'], rh: [['A4', 'D5', 'F#5'], ['G#4', 'B4', 'E5']], cel: ['D2', 'E2'], vln: [n('F#5', 1, { slur: 'start' }), n('A5', 1), n('G#5', 1), n('B5', 1, { slur: 'stop' })], fl: [n('A5', 1, { slur: 'start' }), n('D6', 1), n('B5', 1), n('E6', 1, { slur: 'stop' })] },
    { lh: ['A1', 'E2', 'A2', 'C#3', 'E3', 'C#3', 'A2', 'E2'], rh: [['A4', 'C#5', 'E5'], ['A4', 'C#5', 'E5']], cel: ['A2', 'E2'], vln: [n('A5', 3, { slur: 'start' }), r(1)], fl: [n('C#6', 2, { slur: 'start' }), n('A5', 2, { slur: 'stop' })] },

    // 尾声 (21..24)
    { lh: ['A2', 'E3', 'A3', 'C#4', 'G#2', 'E3', 'B3', 'E4'], rh: [['A4', 'C#5', 'E5'], ['G#4', 'B4', 'E5']], cel: ['A2', 'G#2'], vln: [n('E5', 2, { slur: 'start' }), n('B4', 2, { slur: 'stop' })], fl: [n('C#6', 2, { slur: 'start' }), n('B5', 2, { slur: 'stop' })] },
    { lh: ['F#2', 'C#3', 'F#3', 'A3', 'D2', 'A2', 'D3', 'F#3'], rh: [['A4', 'C#5', 'F#5'], ['A4', 'D5', 'F#5']], cel: ['F#2', 'D2'], vln: [n('C#5', 2, { slur: 'start' }), n('A4', 2, { slur: 'stop' })], fl: [n('A5', 2, { slur: 'start' }), n('F#5', 2, { slur: 'stop' })] },
    { lh: ['C#2', 'A2', 'E3', 'A3', 'E2', 'B2', 'E3', 'G#3'], rh: [['A4', 'C#5', 'E5'], ['G#4', 'B4', 'E5']], cel: ['C#2', 'E2'], vln: [n('C#5', 2, { slur: 'start' }), n('B4', 2, { slur: 'stop' })], fl: [n('E5', 2, { slur: 'start' }), n('G#5', 2, { slur: 'stop' })] },
    { lh: ['A1', 'E2', 'A2', 'E3'], rh: [['A4', 'B4', 'C#5', 'E5']], cel: ['A2'], vln: [n('A4', 4, { fermata: true })], fl: [n('A5', 4, { fermata: true })] }
  ];

  chordProg.forEach((bar, idx) => {
    const mNum = idx + 1;
    const isLast = mNum === chordProg.length;

    const commonMeta = {};
    if (mNum === 1) {
      commonMeta.tempo = 66;
      commonMeta.tempoText = 'Dolce, espressivo';
      commonMeta.dynamic = 'mp';
    } else if (mNum === 5) {
      commonMeta.rehearsal = 'A';
      commonMeta.tempo = 64;
      commonMeta.tempoText = 'cantabile';
      commonMeta.dynamic = 'p';
    } else if (mNum === 13) {
      commonMeta.rehearsal = 'B';
      commonMeta.tempo = 66;
      commonMeta.tempoText = 'appassionato';
      commonMeta.dynamic = 'mf';
    } else if (mNum === 17) {
      commonMeta.dynamic = 'f';
    } else if (mNum === 21) {
      commonMeta.rehearsal = 'C';
      commonMeta.tempo = 56;
      commonMeta.tempoText = 'come prima';
      commonMeta.dynamic = 'p';
    } else if (mNum === 23) {
      commonMeta.tempo = 48;
      commonMeta.tempoText = 'molto rit.';
      commonMeta.dynamic = 'pp';
    } else if (mNum === 24) {
      commonMeta.tempo = 42;
      commonMeta.tempoText = 'morendo';
      commonMeta.dynamic = 'ppp';
      commonMeta.barline = 'light-heavy';
    }

    pianoMeasures.push({
      number: mNum,
      ...commonMeta,
      pedal: isLast
        ? [
            { beat: 0, type: 'change' },
            { beat: 3.9, type: 'stop' }
          ]
        : [
            { beat: 0, type: mNum === 1 ? 'start' : 'change' },
            { beat: 2, type: 'change' }
          ],
      rh: isLast
        ? [n(bar.rh[0], 4, { arpeggiate: true, fermata: true })]
        : [
            n(bar.rh[0], 2, { arpeggiate: true }),
            n(bar.rh[1], 2, { arpeggiate: true })
          ],
      lh: isLast
        ? [n(bar.lh, 4, { arpeggiate: true, fermata: true })]
        : arp8(bar.lh)
    });

    violinMeasures.push({
      number: mNum,
      rehearsal: commonMeta.rehearsal,
      dynamic: commonMeta.dynamic,
      barline: commonMeta.barline,
      notes: bar.vln
    });

    celloMeasures.push({
      number: mNum,
      rehearsal: commonMeta.rehearsal,
      dynamic: commonMeta.dynamic,
      barline: commonMeta.barline,
      notes: isLast
        ? [n(bar.cel[0], 4, { fermata: true })]
        : [
            n(bar.cel[0], 2, { slur: 'start' }),
            n(bar.cel[1], 2, { slur: 'stop' })
          ]
    });

    fluteMeasures.push({
      number: mNum,
      rehearsal: commonMeta.rehearsal,
      dynamic: commonMeta.dynamic,
      barline: commonMeta.barline,
      notes: bar.fl
    });
  });

  return {
    title: 'One more time, One more chance',
    subtitleCn: '秒速五厘米',
    subtitleEn: '5 Centimeters per Second',
    composer: 'Masayoshi Yamazaki',
    arranger: 'Astra Chamber Arr.',
    divisions: 8,
    key: { fifths: 3, mode: 'major' },
    time: { beats: 4, beatType: 4 },
    tempo: 66,
    sections: [
      { name: '前奏', startMeasure: 1, endMeasure: 4 },
      { name: 'A段', rehearsal: 'A', startMeasure: 5, endMeasure: 12 },
      { name: 'B段', rehearsal: 'B', startMeasure: 13, endMeasure: 20 },
      { name: '尾声', rehearsal: 'C', startMeasure: 21, endMeasure: 24 }
    ],
    parts: [
      { id: 'P1', slug: 'piano', name: '钢琴', gmProgram: 0, channel: 0, staves: 2, clef: 'grand', measures: pianoMeasures },
      { id: 'P2', slug: 'violin', name: '小提琴', gmProgram: 40, channel: 1, staves: 1, clef: 'treble', measures: violinMeasures },
      { id: 'P3', slug: 'cello', name: '大提琴', gmProgram: 42, channel: 2, staves: 1, clef: 'bass', measures: celloMeasures },
      { id: 'P4', slug: 'flute', name: '长笛', gmProgram: 73, channel: 3, staves: 1, clef: 'treble', measures: fluteMeasures }
    ]
  };
}

function writePreset(id, spec) {
  const dir = path.join(ROOT_DIR, 'public', 'scores', id);
  const partsDir = path.join(dir, 'parts');
  fs.mkdirSync(partsDir, { recursive: true });

  const fullXml = compileScoreJsonToMusicXml(spec);
  const check = validateMusicXml(fullXml);
  if (!check.valid) {
    throw new Error(`预置曲目 ${id} 校验失败: ${check.error}`);
  }

  const parsedMeta = parseMusicXmlMetadata(fullXml, {
    title: spec.title,
    subtitleCn: spec.subtitleCn,
    subtitleEn: spec.subtitleEn,
    composer: spec.composer,
    arranger: spec.arranger,
    sections: spec.sections
  });

  const meta = {
    id,
    source: 'preset',
    ...parsedMeta
  };

  const partFiles = extractStandaloneParts(fullXml, meta.parts);
  const midiBuf = musicXmlToMidiBuffer(fullXml, meta);

  fs.writeFileSync(path.join(dir, 'full_score.musicxml'), fullXml, 'utf8');
  // 兼容旧路径 score.musicxml
  fs.writeFileSync(path.join(dir, 'score.musicxml'), fullXml, 'utf8');
  fs.writeFileSync(path.join(dir, 'playback.mid'), midiBuf);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');

  for (const pf of partFiles) {
    fs.writeFileSync(path.join(partsDir, pf.fileName), pf.xml, 'utf8');
  }

  console.log(
    `[Preset Generated] ${id} -> ${meta.totalMeasures} measures, ${partFiles.length} parts (${partFiles.map((p) => p.slug).join(', ')}), MIDI ${midiBuf.length} bytes`
  );
}

function syncOrWritePianoPreset() {
  const dir = path.join(ROOT_DIR, 'public', 'scores', 'five-centimeters-piano');
  const existingScorePath = path.join(dir, 'score.musicxml');
  const existingMetaPath = path.join(dir, 'meta.json');

  // 若前端已生成 82 小节完整示范谱（含 timing.json），保留其谱面与 meta.json，仅同步生成匹配的 playback.mid 与 full_score.musicxml
  if (fs.existsSync(existingScorePath) && fs.existsSync(existingMetaPath)) {
    const existingMeta = JSON.parse(fs.readFileSync(existingMetaPath, 'utf8'));
    if (existingMeta.measureCount >= 80 || existingMeta.totalMeasures >= 80) {
      const xml = fs.readFileSync(existingScorePath, 'utf8');
      const parsedMeta = parseMusicXmlMetadata(xml);
      const midiBuf = musicXmlToMidiBuffer(xml, parsedMeta);
      fs.writeFileSync(path.join(dir, 'full_score.musicxml'), xml, 'utf8');
      fs.writeFileSync(path.join(dir, 'playback.mid'), midiBuf);
      console.log(
        `[Preset Synced] five-centimeters-piano -> preserved ${parsedMeta.totalMeasures} measures, synced playback.mid (${midiBuf.length} bytes)`
      );
      return;
    }
  }
  writePreset('five-centimeters-piano', buildPianoSoloSpec());
}

syncOrWritePianoPreset();
writePreset('five-centimeters-quartet', buildChamberQuartetSpec());
