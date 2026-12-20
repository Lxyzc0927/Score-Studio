/**
 * MusicXML 3.1/4.0 核心处理引擎：
 * - .mxl (ZIP) 纯 Node.js 解压（零原生依赖）
 * - MusicXML 校验与元数据/乐器/段落提取
 * - 多乐器独立分解谱提取（parts/<slug>.musicxml），自动继承主谱速度/排练号记号
 * - 结构化 Score JSON -> 出版级 MusicXML 3.1 编译器（自动核对并补齐小节时值，确保 OSMD 3.0 零报错渲染）
 */

import zlib from 'node:zlib';

/**
 * 常用乐器 GM Program 映射与默认配色表（贴合暖樱宣纸色系）
 */
export const PART_PALETTE = [
  '#B93B5D', // 绯樱红（主奏/钢琴）
  '#0A7883', // 青碧蓝（小提琴/左手）
  '#7D5C36', // 暖古铜（大提琴/木吉他）
  '#5B6B94', // 黛青蓝（长笛/木管）
  '#8B5E83', // 梅紫灰（中提琴/竖琴）
  '#4A7C59', // 松绿（贝斯/铜管）
  '#A65E3A'  // 赭褐（打击/扩展）
];

export const GM_INSTRUMENTS = [
  { program: 0, name: '音乐会三角钢琴', enName: 'Acoustic Grand Piano', family: 'keyboard', slug: 'piano', staves: 2, clef: 'grand' },
  { program: 4, name: '电钢琴', enName: 'Electric Piano', family: 'keyboard', slug: 'electric-piano', staves: 2, clef: 'grand' },
  { program: 24, name: '尼龙弦古典吉他', enName: 'Nylon Guitar', family: 'guitar', slug: 'nylon-guitar', staves: 1, clef: 'treble' },
  { program: 25, name: '钢弦木吉他', enName: 'Steel Guitar', family: 'guitar', slug: 'steel-guitar', staves: 1, clef: 'treble' },
  { program: 27, name: '清音电吉他', enName: 'Clean Electric Guitar', family: 'guitar', slug: 'electric-guitar', staves: 1, clef: 'treble' },
  { program: 30, name: '失真电吉他', enName: 'Distortion Guitar', family: 'guitar', slug: 'distortion-guitar', staves: 1, clef: 'treble' },
  { program: 32, name: '原声低音提琴', enName: 'Acoustic Bass', family: 'bass', slug: 'acoustic-bass', staves: 1, clef: 'bass' },
  { program: 33, name: '指弹电贝斯', enName: 'Electric Bass (Finger)', family: 'bass', slug: 'electric-bass', staves: 1, clef: 'bass' },
  { program: 40, name: '小提琴', enName: 'Violin', family: 'strings', slug: 'violin', staves: 1, clef: 'treble' },
  { program: 41, name: '中提琴', enName: 'Viola', family: 'strings', slug: 'viola', staves: 1, clef: 'alto' },
  { program: 42, name: '大提琴', enName: 'Cello', family: 'strings', slug: 'cello', staves: 1, clef: 'bass' },
  { program: 46, name: '竖琴', enName: 'Orchestral Harp', family: 'strings', slug: 'harp', staves: 2, clef: 'grand' },
  { program: 48, name: '弦乐合奏', enName: 'String Ensemble', family: 'strings', slug: 'strings', staves: 1, clef: 'treble' },
  { program: 56, name: '小号', enName: 'Trumpet', family: 'brass', slug: 'trumpet', staves: 1, clef: 'treble' },
  { program: 60, name: '圆号', enName: 'French Horn', family: 'brass', slug: 'french-horn', staves: 1, clef: 'treble' },
  { program: 65, name: '中音萨克斯', enName: 'Alto Saxophone', family: 'woodwind', slug: 'alto-sax', staves: 1, clef: 'treble' },
  { program: 71, name: '单簧管', enName: 'Clarinet', family: 'woodwind', slug: 'clarinet', staves: 1, clef: 'treble' },
  { program: 73, name: '长笛', enName: 'Flute', family: 'woodwind', slug: 'flute', staves: 1, clef: 'treble' },
  { program: 0, name: '标准爵士鼓组', enName: 'Standard Drum Kit', family: 'percussion', slug: 'drums', staves: 1, clef: 'percussion', isPercussion: true, channel: 9 }
];

const INSTRUMENT_KEYWORDS = [
  { re: /drum|perc|kit|鼓|打击/i, preset: { program: 0, family: 'percussion', slug: 'drums', isPercussion: true, channel: 9, clef: 'percussion', staves: 1 } },
  { re: /violin|小提琴|vln/i, preset: { program: 40, family: 'strings', slug: 'violin', clef: 'treble', staves: 1 } },
  { re: /viola|中提琴|vla/i, preset: { program: 41, family: 'strings', slug: 'viola', clef: 'alto', staves: 1 } },
  { re: /cello|violoncello|大提琴|vc/i, preset: { program: 42, family: 'strings', slug: 'cello', clef: 'bass', staves: 1 } },
  { re: /flute|长笛|fl\b/i, preset: { program: 73, family: 'woodwind', slug: 'flute', clef: 'treble', staves: 1 } },
  { re: /whistle|哨笛/i, preset: { program: 78, family: 'woodwind', slug: 'tin-whistle', clef: 'treble', staves: 1 } },
  { re: /oboe|双簧管|ob\b/i, preset: { program: 68, family: 'woodwind', slug: 'oboe', clef: 'treble', staves: 1 } },
  { re: /clarinet|单簧管|cl\b/i, preset: { program: 71, family: 'woodwind', slug: 'clarinet', clef: 'treble', staves: 1 } },
  { re: /bassoon|巴松|bsn\b/i, preset: { program: 70, family: 'woodwind', slug: 'bassoon', clef: 'bass', staves: 1 } },
  { re: /wind\s*ensemble|woodwind|木管合奏/i, preset: { program: 73, family: 'woodwind', slug: 'wind-ensemble', clef: 'treble', staves: 1 } },
  { re: /choir|vocal|soprano|合唱|人声/i, preset: { program: 52, family: 'voice', slug: 'choir', clef: 'treble', staves: 1 } },
  { re: /celesta|glass|crystal|music\s*box|钟琴|水晶钟/i, preset: { program: 10, family: 'pitched-percussion', slug: 'glass-crystal', clef: 'treble', staves: 1 } },
  { re: /sax|萨克斯/i, preset: { program: 65, family: 'woodwind', slug: 'alto-sax', clef: 'treble', staves: 1 } },
  { re: /trumpet|小号/i, preset: { program: 56, family: 'brass', slug: 'trumpet', clef: 'treble', staves: 1 } },
  { re: /horn|圆号/i, preset: { program: 60, family: 'brass', slug: 'french-horn', clef: 'treble', staves: 1 } },
  { re: /harp|竖琴/i, preset: { program: 46, family: 'strings', slug: 'harp', clef: 'grand', staves: 2 } },
  { re: /string|弦乐/i, preset: { program: 48, family: 'strings', slug: 'strings', clef: 'treble', staves: 1 } },
  { re: /nylon|古典吉他/i, preset: { program: 24, family: 'guitar', slug: 'nylon-guitar', clef: 'treble', staves: 1 } },
  { re: /distortion|失真/i, preset: { program: 30, family: 'guitar', slug: 'distortion-guitar', clef: 'treble', staves: 1 } },
  { re: /electric\s*guitar|电吉他/i, preset: { program: 27, family: 'guitar', slug: 'electric-guitar', clef: 'treble', staves: 1 } },
  { re: /guitar|吉他/i, preset: { program: 25, family: 'guitar', slug: 'guitar', clef: 'treble', staves: 1 } },
  { re: /contrabass|upright|double\s*bass|低音提琴/i, preset: { program: 32, family: 'bass', slug: 'acoustic-bass', clef: 'bass', staves: 1 } },
  { re: /bass|贝斯/i, preset: { program: 33, family: 'bass', slug: 'bass', clef: 'bass', staves: 1 } },
  { re: /electric\s*piano|ep|电钢/i, preset: { program: 4, family: 'keyboard', slug: 'electric-piano', clef: 'grand', staves: 2 } },
  { re: /piano|钢琴|pno|keyboard|grand/i, preset: { program: 0, family: 'keyboard', slug: 'piano', clef: 'grand', staves: 2 } }
];

export function inferInstrumentProfile(name = '', programHint = null, isPercussionHint = false) {
  if (isPercussionHint) {
    return { program: 0, family: 'percussion', slug: 'drums', isPercussion: true, clef: 'percussion', staves: 1 };
  }
  const text = String(name || '');
  for (const item of INSTRUMENT_KEYWORDS) {
    if (item.re.test(text)) {
      return {
        ...item.preset,
        program: programHint !== null && programHint !== undefined ? Number(programHint) : item.preset.program
      };
    }
  }
  if (programHint !== null && programHint !== undefined) {
    const p = Number(programHint);
    const exact = GM_INSTRUMENTS.find((g) => !g.isPercussion && g.program === p);
    if (exact) {
      return { program: exact.program, family: exact.family, slug: exact.slug, clef: exact.clef, staves: exact.staves, isPercussion: false };
    }
    if (p >= 0 && p <= 7) return { program: p, family: 'keyboard', slug: 'piano', clef: 'grand', staves: 2, isPercussion: false };
    if (p >= 8 && p <= 15) return { program: p, family: 'pitched-percussion', slug: 'glass-crystal', clef: 'treble', staves: 1, isPercussion: false };
    if (p >= 24 && p <= 31) return { program: p, family: 'guitar', slug: 'guitar', clef: 'treble', staves: 1, isPercussion: false };
    if (p >= 32 && p <= 39) return { program: p, family: 'bass', slug: 'bass', clef: 'bass', staves: 1, isPercussion: false };
    if (p >= 40 && p <= 51) return { program: p, family: 'strings', slug: 'strings', clef: 'treble', staves: 1, isPercussion: false };
    if (p >= 52 && p <= 55) return { program: p, family: 'voice', slug: 'choir', clef: 'treble', staves: 1, isPercussion: false };
    if (p >= 56 && p <= 63) return { program: p, family: 'brass', slug: 'brass', clef: 'treble', staves: 1, isPercussion: false };
    if (p >= 64 && p <= 79) return { program: p, family: 'woodwind', slug: 'woodwind', clef: 'treble', staves: 1, isPercussion: false };
  }
  return { program: 0, family: 'keyboard', slug: 'piano', clef: 'grand', staves: 2, isPercussion: false };
}

export function slugify(text, fallback = 'part') {
  const ascii = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return ascii || fallback;
}

export function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 纯 Node.js .mxl (ZIP) 解压，返回主 MusicXML 字符串
 */
export function extractMxlToMusicXml(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  // 定位 End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('无效的 .mxl 压缩文件（找不到 ZIP EOCD 记录）');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const files = new Map();

  let pos = cdOffset;
  for (let i = 0; i < totalEntries && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const fileName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (fileName.endsWith('/')) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);

    let raw;
    if (method === 0) {
      raw = compData;
    } else if (method === 8) {
      raw = zlib.inflateRawSync(compData);
    } else {
      continue;
    }
    files.set(fileName.replace(/\\/g, '/'), raw);
  }

  if (files.size === 0) {
    throw new Error('.mxl 文件中未找到任何可读条目');
  }

  // 优先解析 META-INF/container.xml 定位主谱路径
  const containerBuf = files.get('META-INF/container.xml');
  if (containerBuf) {
    const containerXml = containerBuf.toString('utf8');
    const match = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
    if (match && files.has(match[1])) {
      return files.get(match[1]).toString('utf8');
    }
  }

  // 兜底：取第一个 .musicxml 或非 META-INF 的 .xml 文件
  for (const [name, data] of files.entries()) {
    if (name.startsWith('META-INF/')) continue;
    if (/\.(musicxml|xml)$/i.test(name)) {
      return data.toString('utf8');
    }
  }

  throw new Error('.mxl 文件中未找到 MusicXML 主文件');
}

/**
 * 校验 MusicXML 基本语法与核心结构
 */
export function validateMusicXml(xml) {
  const text = String(xml || '').trim();
  if (!text) {
    return { valid: false, error: 'MusicXML 内容为空' };
  }
  if (!/<score-partwise\b/i.test(text) || !/<\/score-partwise>/i.test(text)) {
    return { valid: false, error: '缺少 <score-partwise> 根标签（暂仅支持 score-partwise 格式）' };
  }
  if (!/<part-list\b/i.test(text) || !/<\/part-list>/i.test(text)) {
    return { valid: false, error: '缺少 <part-list> 声部定义' };
  }
  if (!/<part\s+id=["'][^"']+["']/i.test(text)) {
    return { valid: false, error: '未包含任何 <part> 乐谱内容' };
  }
  if (!/<measure\b/i.test(text)) {
    return { valid: false, error: '未包含任何 <measure> 小节' };
  }
  return { valid: true, error: null };
}

/**
 * 清洗歌曲来源作品名（如电影/动画/剧集/游戏/专辑出处）
 * 查不到、占位符、工具标签或单曲说明一律置空字符串 ""
 */
const NON_ORIGIN_PATTERNS = [
  /^(?:无|暂无|未知|不详|单曲|独立单曲|原创|原创单曲|纯音乐|器乐曲|钢琴曲|未标注)$/i,
  /^(?:none|n\/a|na|null|undefined|unknown|single|original|original\s+single|standalone|untitled|-+|—+)$/i,
  /^imported\s+midi$/i
];

export function sanitizeOriginSubtitle(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  for (const re of NON_ORIGIN_PATTERNS) {
    if (re.test(s)) return '';
  }
  return s;
}

/**
 * 清洗作曲和编曲署名，过滤占位词及工具名。
 */
const NON_CREDIT_PATTERNS = [
  /^(?:无|暂无|未知|不详|佚名|未标注|无改编|原曲|无编曲)$/i,
  /^(?:none|n\/a|na|null|undefined|unknown|unknown\s+composer|unknown\s+arranger|anonymous|-+|—+)$/i,
  /^astra\s+score\s+studio$/i,
  /\/\s*astra\s+score\s+studio$/i
];

export function sanitizeCreditName(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  for (const re of NON_CREDIT_PATTERNS) {
    if (re.test(s)) return '';
  }
  return s;
}

function getTagText(xml, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = xml.match(re);
  return m ? xmlUnescape(m[1].replace(/<[^>]+>/g, '').trim()) : '';
}

function getCreatorByType(xml, type) {
  const re = new RegExp(`<creator\\b[^>]*type=["']${type}["'][^>]*>([\\s\\S]*?)<\\/creator>`, 'i');
  const m = xml.match(re);
  return m ? xmlUnescape(m[1].trim()) : '';
}

/**
 * 从标准 MusicXML 提取元信息、各乐器分谱与段落结构
 */
export function parseMusicXmlMetadata(xml, overrides = {}) {
  const text = String(xml || '');
  const title =
    overrides.title ||
    getTagText(text, 'work-title') ||
    getTagText(text, 'movement-title') ||
    'Untitled Score';

  const composer = sanitizeCreditName(overrides.composer ?? getCreatorByType(text, 'composer'));
  const arranger = sanitizeCreditName(overrides.arranger ?? getCreatorByType(text, 'arranger'));

  // 提取 part-list
  const partListMatch = text.match(/<part-list\b[^>]*>([\s\S]*?)<\/part-list>/i);
  const partListXml = partListMatch ? partListMatch[1] : '';
  const scorePartRegex = /<score-part\b[^>]*id=["']([^"']+)["'][^>]*>([\s\S]*?)<\/score-part>/gi;

  const parts = [];
  const usedSlugs = new Set();
  const usedChannels = new Set();
  let nextNonPercChannel = 0;

  const allocChannel = (preferred, isPerc) => {
    if (isPerc) return 9;
    if (preferred !== null && preferred >= 0 && preferred <= 15 && preferred !== 9 && !usedChannels.has(preferred)) {
      usedChannels.add(preferred);
      return preferred;
    }
    while (nextNonPercChannel === 9 || usedChannels.has(nextNonPercChannel)) {
      nextNonPercChannel++;
    }
    const ch = nextNonPercChannel <= 15 ? nextNonPercChannel : 0;
    usedChannels.add(ch);
    nextNonPercChannel++;
    return ch;
  };

  let spMatch;
  let partIdx = 0;
  while ((spMatch = scorePartRegex.exec(partListXml)) !== null) {
    const id = spMatch[1];
    const block = spMatch[2];
    const partName = getTagText(block, 'part-name') || `Instrument ${partIdx + 1}`;
    const midiProgStr = getTagText(block, 'midi-program');
    const midiChanStr = getTagText(block, 'midi-channel');
    const hasUnpitched = /<midi-unpitched>/i.test(block);

    const xmlChannel0 = midiChanStr ? Number(midiChanStr) - 1 : null;
    const isPerc = hasUnpitched || xmlChannel0 === 9 || /drum|perc|鼓/i.test(partName);
    const xmlProg0 = midiProgStr ? Math.max(0, Math.min(127, Number(midiProgStr) - 1)) : null;

    const profile = inferInstrumentProfile(partName, xmlProg0, isPerc);
    const gmProgram = xmlProg0 !== null ? xmlProg0 : profile.program;
    const channel = allocChannel(xmlChannel0, profile.isPercussion || isPerc);

    let slug = slugify(profile.slug || partName, `part-${partIdx + 1}`);
    if (usedSlugs.has(slug)) {
      let suffix = 2;
      while (usedSlugs.has(`${slug}-${suffix}`)) suffix++;
      slug = `${slug}-${suffix}`;
    }
    usedSlugs.add(slug);

    // 探测该 part 的谱表数量（如钢琴双行大谱表）
    const partBodyRe = new RegExp(`<part\\b[^>]*id=["']${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>([\\s\\S]*?)<\\/part>`, 'i');
    const partBody = text.match(partBodyRe)?.[1] || '';
    const stavesMatch = partBody.match(/<staves>(\d+)<\/staves>/i);
    const staves = stavesMatch ? Number(stavesMatch[1]) : profile.staves || 1;

    parts.push({
      id,
      slug,
      name: partName,
      instrumentFamily: profile.family,
      gmProgram,
      channel,
      staves,
      isPercussion: Boolean(profile.isPercussion || isPerc),
      scorePath: `parts/${slug}.musicxml`,
      color: PART_PALETTE[partIdx % PART_PALETTE.length]
    });
    partIdx++;
  }

  // 解析第一个 part 的小节与排练号段落
  const firstPartMatch = text.match(/<part\b[^>]*>([\s\S]*?)<\/part>/i);
  const firstPartXml = firstPartMatch ? firstPartMatch[1] : '';
  const measureRegex = /<measure\b[^>]*number=["']([^"']+)["'][^>]*>([\s\S]*?)<\/measure>/gi;

  let measureCount = 0;
  let firstKey = { fifths: 0, mode: 'major' };
  let firstTime = { beats: 4, beatType: 4 };
  let initialTempo = 72;
  let foundKey = false;
  let foundTime = false;
  let foundTempo = false;
  const rehearsalMarkers = [];

  let mMatch;
  while ((mMatch = measureRegex.exec(firstPartXml)) !== null) {
    measureCount++;
    const mNum = Number.parseInt(mMatch[1], 10) || measureCount;
    const mBody = mMatch[2];

    if (!foundKey) {
      const f = mBody.match(/<fifths>(-?\d+)<\/fifths>/i);
      if (f) {
        foundKey = true;
        const mode = mBody.match(/<mode>([^<]+)<\/mode>/i)?.[1]?.trim() || 'major';
        firstKey = { fifths: Number(f[1]), mode };
      }
    }
    if (!foundTime) {
      const b = mBody.match(/<beats>(\d+)<\/beats>/i);
      const bt = mBody.match(/<beat-type>(\d+)<\/beat-type>/i);
      if (b && bt) {
        foundTime = true;
        firstTime = { beats: Number(b[1]), beatType: Number(bt[1]) };
      }
    }
    if (!foundTempo) {
      const tp = mBody.match(/tempo=["']([0-9.]+)["']/i);
      if (tp) {
        foundTempo = true;
        initialTempo = Math.round(Number(tp[1]));
      }
    }

    const rehMatch = mBody.match(/<rehearsal\b[^>]*>([\s\S]*?)<\/rehearsal>/i);
    if (rehMatch) {
      const label = xmlUnescape(rehMatch[1].replace(/<[^>]+>/g, '').trim());
      if (label) {
        rehearsalMarkers.push({ label, startMeasure: mNum });
      }
    }
  }

  const totalMeasures = Math.max(1, measureCount);
  let sections = [];
  if (Array.isArray(overrides.sections) && overrides.sections.length > 0) {
    sections = overrides.sections;
  } else if (rehearsalMarkers.length > 0) {
    if (rehearsalMarkers[0].startMeasure > 1) {
      sections.push({
        name: '前奏',
        startMeasure: 1,
        endMeasure: rehearsalMarkers[0].startMeasure - 1
      });
    }
    for (let i = 0; i < rehearsalMarkers.length; i++) {
      const cur = rehearsalMarkers[i];
      const nextStart =
        i + 1 < rehearsalMarkers.length ? rehearsalMarkers[i + 1].startMeasure - 1 : totalMeasures;
      const prettyName = /^[A-Z]$/.test(cur.label) ? `${cur.label}段` : cur.label;
      sections.push({
        name: prettyName,
        rehearsal: cur.label,
        startMeasure: cur.startMeasure,
        endMeasure: Math.max(cur.startMeasure, nextStart)
      });
    }
  } else {
    // 若谱面未标注排练号，按合理乐句自动划分段落
    const chunkSize = totalMeasures <= 8 ? totalMeasures : Math.max(4, Math.ceil(totalMeasures / 4));
    const names = ['前奏', '主歌', '副歌', '尾声'];
    let cur = 1;
    let idx = 0;
    while (cur <= totalMeasures) {
      const end = Math.min(totalMeasures, cur + chunkSize - 1);
      sections.push({
        name: names[idx] || `段落 ${idx + 1}`,
        startMeasure: cur,
        endMeasure: end
      });
      cur = end + 1;
      idx++;
    }
  }

  // 仅从显式标注来源的 miscellaneous-field 读取出处作品名；未标注或无来源则置空
  const miscSourceCn = text.match(/<miscellaneous-field\b[^>]*name=["'](?:source-cn|subtitle-cn|origin-cn)["'][^>]*>([\s\S]*?)<\/miscellaneous-field>/i)?.[1];
  const miscSourceEn = text.match(/<miscellaneous-field\b[^>]*name=["'](?:source-en|subtitle-en|origin-en)["'][^>]*>([\s\S]*?)<\/miscellaneous-field>/i)?.[1];

  const miscArrangerLabel = text.match(/<miscellaneous-field\b[^>]*name=["']arranger-label["'][^>]*>([\s\S]*?)<\/miscellaneous-field>/i)?.[1];
  const arrangerLabel = arranger
    ? String(overrides.arrangerLabel ?? (miscArrangerLabel ? xmlUnescape(miscArrangerLabel.trim()) : '')).trim()
    : '';

  return {
    title,
    subtitleCn: sanitizeOriginSubtitle(overrides.subtitleCn ?? (miscSourceCn ? xmlUnescape(miscSourceCn.trim()) : '')),
    subtitleEn: sanitizeOriginSubtitle(overrides.subtitleEn ?? (miscSourceEn ? xmlUnescape(miscSourceEn.trim()) : '')),
    composer,
    arranger,
    ...(arrangerLabel ? { arrangerLabel } : {}),
    totalMeasures,
    initialTempo,
    keySignature: firstKey,
    timeSignature: firstTime,
    sections,
    fullScorePath: 'full_score.musicxml',
    midiPath: 'playback.mid',
    parts
  };
}

/**
 * 将多乐器总谱精确拆分为各个独立可渲染的单乐器 MusicXML 分谱（parts/<slug>.musicxml）
 */
export function extractStandaloneParts(fullXml, partsMeta = null) {
  const xml = String(fullXml || '');
  const meta = partsMeta ? { parts: partsMeta } : parseMusicXmlMetadata(xml);

  const partListMatch = xml.match(/<part-list\b[^>]*>[\s\S]*?<\/part-list>/i);
  if (!partListMatch) {
    throw new Error('总谱缺少 <part-list>，无法拆分独立分谱');
  }

  const headerBeforePartList = xml.slice(0, partListMatch.index);
  const partListXml = partListMatch[0];

  // 提取所有 score-part 和 part 块
  const scorePartMap = new Map();
  const spRegex = /<score-part\b[^>]*id=["']([^"']+)["'][^>]*>[\s\S]*?<\/score-part>/gi;
  let m;
  while ((m = spRegex.exec(partListXml)) !== null) {
    scorePartMap.set(m[1], m[0]);
  }

  const partBlockMap = new Map();
  const partRegex = /<part\b[^>]*id=["']([^"']+)["'][^>]*>[\s\S]*?<\/part>/gi;
  while ((m = partRegex.exec(xml)) !== null) {
    partBlockMap.set(m[1], m[0]);
  }

  // 提取第一声部每小节的全局速度/排练号指令，用于补全其他分谱缺失的全局记号
  const firstPartId = meta.parts[0]?.id;
  const masterDirectionsByMeasure = new Map();
  if (firstPartId && partBlockMap.has(firstPartId)) {
    const firstBlock = partBlockMap.get(firstPartId);
    const mRe = /<measure\b[^>]*number=["']([^"']+)["'][^>]*>([\s\S]*?)<\/measure>/gi;
    let mm;
    while ((mm = mRe.exec(firstBlock)) !== null) {
      const mNum = mm[1];
      const body = mm[2];
      const dirs = [];
      const dirRe = /<direction\b[^>]*>[\s\S]*?<\/direction>/gi;
      let dm;
      while ((dm = dirRe.exec(body)) !== null) {
        if (/<rehearsal\b|<sound\b[^>]*tempo=/i.test(dm[0])) {
          dirs.push(dm[0]);
        }
      }
      if (dirs.length > 0) {
        masterDirectionsByMeasure.set(mNum, dirs);
      }
    }
  }

  const results = [];
  for (let i = 0; i < meta.parts.length; i++) {
    const p = meta.parts[i];
    const spBlock = scorePartMap.get(p.id);
    let partBlock = partBlockMap.get(p.id);
    if (!spBlock || !partBlock) continue;

    // 非第一声部若缺少全局排练号或速度指示，从主谱自动继承
    if (i > 0 && masterDirectionsByMeasure.size > 0) {
      partBlock = partBlock.replace(
        /(<measure\b[^>]*number=["']([^"']+)["'][^>]*>)([\s\S]*?)(<\/measure>)/gi,
        (full, openTag, mNum, body, closeTag) => {
          const masterDirs = masterDirectionsByMeasure.get(mNum);
          if (!masterDirs || masterDirs.length === 0) return full;
          const toInject = [];
          for (const d of masterDirs) {
            const hasReh = /<rehearsal\b/i.test(d);
            const hasTempo = /<sound\b[^>]*tempo=/i.test(d);
            if (hasReh && !/<rehearsal\b/i.test(body)) {
              toInject.push(d);
            } else if (hasTempo && !/<sound\b[^>]*tempo=/i.test(body)) {
              toInject.push(d);
            }
          }
          if (toInject.length === 0) return full;
          // 插在 <attributes>...</attributes> 之后或小节开头
          const attrEnd = body.indexOf('</attributes>');
          if (attrEnd !== -1) {
            const insertAt = attrEnd + '</attributes>'.length;
            return `${openTag}${body.slice(0, insertAt)}\n      ${toInject.join('\n      ')}${body.slice(insertAt)}${closeTag}`;
          }
          return `${openTag}\n      ${toInject.join('\n      ')}${body}${closeTag}`;
        }
      );
    }

    const standaloneXml = `${headerBeforePartList}<part-list>\n    ${spBlock}\n  </part-list>\n  ${partBlock}\n</score-partwise>\n`;
    results.push({
      part: p,
      slug: p.slug,
      fileName: `${p.slug}.musicxml`,
      relativePath: `parts/${p.slug}.musicxml`,
      xml: standaloneXml
    });
  }

  return results;
}

/* ============================================================================
 * 音高拼写与节奏拆分工具（供结构化 Score JSON -> MusicXML 3.1 编译器使用）
 * ============================================================================ */

const STEP_TO_SEMITONE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

const SHARP_SPELLING = [
  ['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0],
  ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0]
];

const FLAT_SPELLING = [
  ['C', 0], ['D', -1], ['D', 0], ['E', -1], ['E', 0], ['F', 0],
  ['G', -1], ['G', 0], ['A', -1], ['A', 0], ['B', -1], ['B', 0]
];

export function midiToPitchParts(midi, fifths = 0) {
  const clamped = Math.max(21, Math.min(108, Math.round(midi)));
  const pc = ((clamped % 12) + 12) % 12;
  const octave = Math.floor(clamped / 12) - 1;
  const table = fifths < 0 ? FLAT_SPELLING : SHARP_SPELLING;
  const [step, alter] = table[pc];
  return { step, alter, octave, midi: clamped };
}

export function parsePitchSpec(pitchInput, fifths = 0) {
  if (typeof pitchInput === 'number' && Number.isFinite(pitchInput)) {
    return midiToPitchParts(pitchInput, fifths);
  }
  const str = String(pitchInput || '').trim();
  const m = str.match(/^([A-Ga-g])([#b♯♭]{0,2})(-?\d)$/);
  if (!m) {
    throw new Error(`无法识别的音高记号: "${pitchInput}"`);
  }
  const step = m[1].toUpperCase();
  const acc = m[2] || '';
  let alter = 0;
  for (const ch of acc) {
    if (ch === '#' || ch === '♯') alter++;
    else if (ch === 'b' || ch === '♭') alter--;
  }
  const octave = Number(m[3]);
  const midi = (octave + 1) * 12 + STEP_TO_SEMITONE[step] + alter;
  return { step, alter, octave, midi };
}

/**
 * 将任意以 ticks（divisions 基准）表示的时值，拆解为合法的 MusicXML 音符类型与附点序列
 * divisions 默认 8（即 1 拍 = 8 ticks：全=32, 二分=16, 四分=8, 八分=4, 十六分=2, 三十二分=1）
 */
const STANDARD_DURATIONS = (divisions) => [
  { ticks: divisions * 4, type: 'whole', dots: 0 },
  { ticks: divisions * 3, type: 'half', dots: 1 },
  { ticks: divisions * 2, type: 'half', dots: 0 },
  { ticks: Math.round(divisions * 1.5), type: 'quarter', dots: 1 },
  { ticks: divisions, type: 'quarter', dots: 0 },
  { ticks: Math.round(divisions * 0.75), type: 'eighth', dots: 1 },
  { ticks: Math.round(divisions * 0.5), type: 'eighth', dots: 0 },
  { ticks: Math.round(divisions * 0.375), type: '16th', dots: 1 },
  { ticks: Math.round(divisions * 0.25), type: '16th', dots: 0 },
  { ticks: Math.round(divisions * 0.125), type: '32nd', dots: 0 }
].filter((d) => d.ticks >= 1 && Number.isInteger(d.ticks));

const DURATION_NAME_TO_BEATS = {
  whole: 4,
  'dotted-half': 3,
  'half.': 3,
  half: 2,
  'dotted-quarter': 1.5,
  'quarter.': 1.5,
  quarter: 1,
  'dotted-eighth': 0.75,
  'eighth.': 0.75,
  eighth: 0.5,
  'dotted-16th': 0.375,
  '16th': 0.25,
  sixteenth: 0.25,
  '32nd': 0.125,
  thirtysecond: 0.125
};

/**
 * 兼容数字拍数、分数字符串（如 "3/8"）与英文时值名（如 "quarter" / "dotted-quarter"）
 */
export function parseDurationBeats(value, fallback = 1) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (s in DURATION_NAME_TO_BEATS) return DURATION_NAME_TO_BEATS[s];
  const frac = s.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    if (den > 0 && num > 0) return (num / den) * 4;
  }
  const num = Number(s);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function decomposeDurationTicks(totalTicks, divisions = 8) {
  let rem = Math.max(1, Math.round(totalTicks));
  const table = STANDARD_DURATIONS(divisions);
  const parts = [];
  let guard = 0;
  while (rem > 0 && guard++ < 16) {
    const match = table.find((d) => d.ticks <= rem);
    if (!match) {
      parts.push({ ticks: rem, type: '32nd', dots: 0 });
      break;
    }
    parts.push(match);
    rem -= match.ticks;
  }
  return parts;
}

/**
 * 将结构化 Score JSON 蓝图编译为标准、严格小节对齐的 MusicXML 3.1 文档
 *
 * ScoreSpec 结构说明：
 * {
 *   title, subtitleCn, subtitleEn, composer, arranger,
 *   divisions?: 8,
 *   key?: { fifths: 3, mode: 'major' },
 *   time?: { beats: 4, beatType: 4 },
 *   tempo?: 66,
 *   sections?: [{ name, rehearsal, startMeasure, endMeasure }],
 *   parts: [
 *     {
 *       id: 'P1', slug: 'piano', name: 'Piano', gmProgram: 0, channel: 0,
 *       staves: 2, clef: 'grand' | 'treble' | 'bass' | 'alto' | 'percussion',
 *       isPercussion?: false,
 *       measures: [
 *         {
 *           number: 1,
 *           rehearsal?: 'A',
 *           tempo?: 66,
 *           tempoText?: 'Dolce, rubato',
 *           expression?: 'cantabile',
 *           dynamic?: 'mp',
 *           wedge?: 'crescendo' | 'diminuendo' | 'stop',
 *           pedal?: [{ beat: 0, type: 'start' }, { beat: 2, type: 'change' }, { beat: 3.9, type: 'stop' }] | 'start' | 'change' | 'stop',
 *           key?: { fifths, mode },
 *           time?: { beats, beatType },
 *           barline?: 'light-heavy' | 'light-light',
 *           // 钢琴双行谱使用 rh / lh，单行乐器使用 notes（或 voices 数组）
 *           rh?: [ { pitch: 'A4' | ['A4','C#5'], duration: 1, tie?: 'start'|'stop'|'continue', slur?: 'start'|'stop', arpeggiate?: true, dynamic?: 'mf', staccato?: true, accent?: true, tenuto?: true, fermata?: true, lyric?: '' } ],
 *           lh?: [ ... ],
 *           notes?: [ ... ],
 *           voices?: [ { voice: 1, staff: 1, events: [...] } ]
 *         }
 *       ]
 *     }
 *   ]
 * }
 */
export function compileScoreJsonToMusicXml(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new Error('ScoreSpec 必须为对象');
  }
  if (!Array.isArray(spec.parts) || spec.parts.length === 0) {
    throw new Error('ScoreSpec.parts 至少需要包含一个乐器声部');
  }

  const divisions = Number(spec.divisions) || 8;
  const defaultKey = {
    fifths: Number(spec.key?.fifths ?? 0),
    mode: spec.key?.mode === 'minor' ? 'minor' : 'major'
  };
  const defaultTime = {
    beats: Number(spec.time?.beats ?? 4),
    beatType: Number(spec.time?.beatType ?? 4)
  };
  const defaultTempo = Number(spec.tempo ?? 72);

  const lines = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">');
  lines.push('<score-partwise version="3.1">');
  lines.push('  <work>');
  lines.push(`    <work-title>${xmlEscape(spec.title || 'Untitled Score')}</work-title>`);
  lines.push('  </work>');
  lines.push('  <identification>');
  const cleanComposer = sanitizeCreditName(spec.composer);
  const cleanArranger = sanitizeCreditName(spec.arranger);
  if (cleanComposer) {
    lines.push(`    <creator type="composer">${xmlEscape(cleanComposer)}</creator>`);
  }
  if (cleanArranger) {
    lines.push(`    <creator type="arranger">${xmlEscape(cleanArranger)}</creator>`);
  }
  lines.push('    <encoding>');
  lines.push('      <software>Astra Score Studio Compiler</software>');
  lines.push('    </encoding>');
  const cleanOriginCn = sanitizeOriginSubtitle(spec.subtitleCn);
  const cleanOriginEn = sanitizeOriginSubtitle(spec.subtitleEn);
  const cleanArrangerLabel = cleanArranger && spec.arrangerLabel ? String(spec.arrangerLabel).trim() : '';
  if (cleanOriginCn || cleanOriginEn || cleanArrangerLabel) {
    lines.push('    <miscellaneous>');
    if (cleanOriginCn) {
      lines.push(`      <miscellaneous-field name="source-cn">${xmlEscape(cleanOriginCn)}</miscellaneous-field>`);
    }
    if (cleanOriginEn) {
      lines.push(`      <miscellaneous-field name="source-en">${xmlEscape(cleanOriginEn)}</miscellaneous-field>`);
    }
    if (cleanArrangerLabel) {
      lines.push(`      <miscellaneous-field name="arranger-label">${xmlEscape(cleanArrangerLabel)}</miscellaneous-field>`);
    }
    lines.push('    </miscellaneous>');
  }
  lines.push('  </identification>');

  // Part list
  lines.push('  <part-list>');
  spec.parts.forEach((p, idx) => {
    const id = p.id || `P${idx + 1}`;
    const name = p.name || `Part ${idx + 1}`;
    const isPerc = Boolean(p.isPercussion || p.clef === 'percussion');
    const ch = isPerc ? 10 : Math.max(1, Math.min(16, (Number(p.channel ?? idx) || 0) + 1));
    const prog = Math.max(1, Math.min(128, (Number(p.gmProgram ?? 0) || 0) + 1));

    lines.push(`    <score-part id="${xmlEscape(id)}">`);
    lines.push(`      <part-name>${xmlEscape(name)}</part-name>`);
    lines.push(`      <score-instrument id="${xmlEscape(id)}-I1">`);
    lines.push(`        <instrument-name>${xmlEscape(name)}</instrument-name>`);
    lines.push('      </score-instrument>');
    lines.push(`      <midi-instrument id="${xmlEscape(id)}-I1">`);
    lines.push(`        <midi-channel>${ch}</midi-channel>`);
    if (!isPerc) {
      lines.push(`        <midi-program>${prog}</midi-program>`);
    }
    lines.push('      </midi-instrument>');
    lines.push('    </score-part>');
  });
  lines.push('  </part-list>');

  // Determine uniform measure count across all parts
  const maxMeasures = Math.max(
    1,
    ...spec.parts.map((p) => (Array.isArray(p.measures) ? p.measures.length : 0))
  );

  // Parts
  spec.parts.forEach((p, pIdx) => {
    const id = p.id || `P${pIdx + 1}`;
    const isPerc = Boolean(p.isPercussion || p.clef === 'percussion');
    const hasTwoStaves =
      p.staves === 2 ||
      p.clef === 'grand' ||
      (Array.isArray(p.measures) && p.measures.some((m) => Array.isArray(m?.rh) || Array.isArray(m?.lh)));
    const staves = hasTwoStaves ? 2 : 1;

    lines.push(`  <part id="${xmlEscape(id)}">`);

    let currentKey = { ...defaultKey };
    let currentTime = { ...defaultTime };

    for (let mIdx = 0; mIdx < maxMeasures; mIdx++) {
      const mSpec = (Array.isArray(p.measures) ? p.measures[mIdx] : null) || {};
      const mNum = mIdx + 1;
      const keyChanged = mSpec.key && (mSpec.key.fifths !== currentKey.fifths || mSpec.key.mode !== currentKey.mode);
      const timeChanged = mSpec.time && (mSpec.time.beats !== currentTime.beats || mSpec.time.beatType !== currentTime.beatType);

      if (keyChanged) {
        currentKey = {
          fifths: Number(mSpec.key.fifths ?? currentKey.fifths),
          mode: mSpec.key.mode === 'minor' ? 'minor' : 'major'
        };
      }
      if (timeChanged) {
        currentTime = {
          beats: Number(mSpec.time.beats ?? currentTime.beats),
          beatType: Number(mSpec.time.beatType ?? currentTime.beatType)
        };
      }

      const measureTotalTicks = Math.round(divisions * currentTime.beats * (4 / currentTime.beatType));

      lines.push(`    <measure number="${mNum}">`);

      // Attributes on first measure or when key/time changes
      if (mIdx === 0 || keyChanged || timeChanged) {
        lines.push('      <attributes>');
        if (mIdx === 0) {
          lines.push(`        <divisions>${divisions}</divisions>`);
        }
        if (mIdx === 0 || keyChanged) {
          lines.push('        <key>');
          lines.push(`          <fifths>${isPerc ? 0 : currentKey.fifths}</fifths>`);
          lines.push(`          <mode>${currentKey.mode}</mode>`);
          lines.push('        </key>');
        }
        if (mIdx === 0 || timeChanged) {
          const symAttr = currentTime.beats === 4 && currentTime.beatType === 4 ? ' symbol="common"' : '';
          lines.push(`        <time${symAttr}>`);
          lines.push(`          <beats>${currentTime.beats}</beats>`);
          lines.push(`          <beat-type>${currentTime.beatType}</beat-type>`);
          lines.push('        </time>');
        }
        if (mIdx === 0) {
          if (staves === 2) {
            lines.push('        <staves>2</staves>');
            lines.push('        <clef number="1"><sign>G</sign><line>2</line></clef>');
            lines.push('        <clef number="2"><sign>F</sign><line>4</line></clef>');
          } else {
            const clefXml = renderClefXml(p.clef, isPerc);
            lines.push(`        ${clefXml}`);
          }
        }
        lines.push('      </attributes>');
      }

      // Measure-level directions: rehearsal, tempo, expression, dynamic, wedge
      if (mSpec.rehearsal) {
        lines.push('      <direction placement="above">');
        lines.push('        <direction-type>');
        lines.push(`          <rehearsal enclosure="square">${xmlEscape(mSpec.rehearsal)}</rehearsal>`);
        lines.push('        </direction-type>');
        lines.push('      </direction>');
      }

      const tempoVal = mSpec.tempo ?? (mIdx === 0 && pIdx === 0 ? defaultTempo : null);
      if (tempoVal || mSpec.tempoText) {
        lines.push('      <direction placement="above">');
        lines.push('        <direction-type>');
        if (mSpec.tempoText) {
          lines.push(`          <words font-style="italic">${xmlEscape(mSpec.tempoText)}</words>`);
        }
        if (tempoVal) {
          lines.push('          <metronome parentheses="yes">');
          lines.push('            <beat-unit>quarter</beat-unit>');
          lines.push(`            <per-minute>${Math.round(Number(tempoVal))}</per-minute>`);
          lines.push('          </metronome>');
        }
        lines.push('        </direction-type>');
        if (tempoVal) {
          lines.push(`        <sound tempo="${Number(tempoVal)}"/>`);
        }
        lines.push('      </direction>');
      }

      if (mSpec.expression) {
        lines.push('      <direction placement="above">');
        lines.push('        <direction-type>');
        lines.push(`          <words font-style="italic">${xmlEscape(mSpec.expression)}</words>`);
        lines.push('        </direction-type>');
        lines.push('      </direction>');
      }

      if (mSpec.dynamic) {
        lines.push(renderDynamicDirection(mSpec.dynamic, staves === 2 ? 1 : null));
      }

      if (mSpec.wedge) {
        lines.push('      <direction placement="below">');
        lines.push('        <direction-type>');
        lines.push(`          <wedge type="${xmlEscape(mSpec.wedge)}"/>`);
        lines.push('        </direction-type>');
        lines.push('      </direction>');
      }

      // Collect voices to emit
      const voiceStreams = [];
      if (Array.isArray(mSpec.voices) && mSpec.voices.length > 0) {
        for (const v of mSpec.voices) {
          voiceStreams.push({
            voice: Number(v.voice) || 1,
            staff: staves === 2 ? Number(v.staff) || 1 : 1,
            events: Array.isArray(v.events) ? v.events : []
          });
        }
      } else if (staves === 2) {
        voiceStreams.push({ voice: 1, staff: 1, events: Array.isArray(mSpec.rh) ? mSpec.rh : Array.isArray(mSpec.notes) ? mSpec.notes : [] });
        voiceStreams.push({ voice: 2, staff: 2, events: Array.isArray(mSpec.lh) ? mSpec.lh : [] });
      } else {
        voiceStreams.push({ voice: 1, staff: 1, events: Array.isArray(mSpec.notes) ? mSpec.notes : Array.isArray(mSpec.rh) ? mSpec.rh : [] });
      }

      // 规范化踏板事件（支持 string 或 [{ beat, type }]）
      const pedalEvents = normalizePedalEvents(mSpec.pedal, divisions, measureTotalTicks);

      voiceStreams.forEach((stream, sIdx) => {
        if (sIdx > 0) {
          lines.push(`      <backup><duration>${measureTotalTicks}</duration></backup>`);
        }

        // 在最低谱表（钢琴 staff 2 或单行 staff 1）中按拍点插入踏板记号
        const attachPedals = sIdx === voiceStreams.length - 1 && pedalEvents.length > 0;
        let pedalCursor = 0;

        let cursorTicks = 0;
        for (const ev of stream.events) {
          if (cursorTicks >= measureTotalTicks) break;

          while (attachPedals && pedalCursor < pedalEvents.length && pedalEvents[pedalCursor].tick <= cursorTicks) {
            lines.push(renderPedalDirection(pedalEvents[pedalCursor].type, staves === 2 ? 2 : 1));
            pedalCursor++;
          }

          if (ev.dynamic) {
            lines.push(renderDynamicDirection(ev.dynamic, staves === 2 ? stream.staff : null));
          }
          if (ev.words) {
            lines.push('      <direction placement="above">');
            lines.push('        <direction-type>');
            lines.push(`          <words font-style="italic">${xmlEscape(ev.words)}</words>`);
            lines.push('        </direction-type>');
            if (staves === 2) lines.push(`        <staff>${stream.staff}</staff>`);
            lines.push('      </direction>');
          }

          const rawDurBeats = parseDurationBeats(ev.duration ?? ev.beats ?? ev.type, 1);
          let durTicks = Math.max(1, Math.round(rawDurBeats * divisions));
          if (cursorTicks + durTicks > measureTotalTicks) {
            durTicks = measureTotalTicks - cursorTicks;
          }

          const pieces = decomposeDurationTicks(durTicks, divisions);
          const isRest = ev.rest === true || ev.pitch === 'rest' || ev.pitch === null || ev.pitch === undefined;

          pieces.forEach((piece, pieceIdx) => {
            const tieFlags = [];
            if (pieceIdx === 0 && (ev.tie === 'stop' || ev.tie === 'continue')) tieFlags.push('stop');
            if (pieceIdx > 0) tieFlags.push('stop');
            if (pieceIdx < pieces.length - 1) tieFlags.push('start');
            if (pieceIdx === pieces.length - 1 && (ev.tie === 'start' || ev.tie === 'continue')) tieFlags.push('start');

            if (isRest) {
              lines.push(
                renderRestNoteXml({
                  duration: piece.ticks,
                  type: piece.type,
                  dots: piece.dots,
                  voice: stream.voice,
                  staff: staves === 2 ? stream.staff : null,
                  fermata: pieceIdx === pieces.length - 1 && Boolean(ev.fermata)
                })
              );
            } else {
              const pitchList = Array.isArray(ev.pitch) ? ev.pitch : [ev.pitch];
              pitchList.forEach((pItem, nIdx) => {
                const parsedPitch = parsePitchSpec(pItem, currentKey.fifths);
                lines.push(
                  renderPitchedNoteXml({
                    pitch: parsedPitch,
                    duration: piece.ticks,
                    type: piece.type,
                    dots: piece.dots,
                    voice: stream.voice,
                    staff: staves === 2 ? stream.staff : null,
                    chord: nIdx > 0,
                    ties: tieFlags,
                    slur: nIdx === 0 && pieceIdx === 0 ? ev.slur : null,
                    arpeggiate: Boolean(ev.arpeggiate && pieceIdx === 0),
                    staccato: nIdx === 0 && pieceIdx === 0 && Boolean(ev.staccato),
                    accent: nIdx === 0 && pieceIdx === 0 && Boolean(ev.accent),
                    tenuto: nIdx === 0 && pieceIdx === 0 && Boolean(ev.tenuto),
                    fermata: nIdx === 0 && pieceIdx === pieces.length - 1 && Boolean(ev.fermata),
                    isPercussion: isPerc
                  })
                );
              });
            }
          });

          cursorTicks += durTicks;
        }

        // 若本声部时值不足一整小节，自动补齐休止符（避免 OSMD 报小节不满）
        if (cursorTicks < measureTotalTicks) {
          const padPieces = decomposeDurationTicks(measureTotalTicks - cursorTicks, divisions);
          for (const piece of padPieces) {
            lines.push(
              renderRestNoteXml({
                duration: piece.ticks,
                type: piece.type,
                dots: piece.dots,
                voice: stream.voice,
                staff: staves === 2 ? stream.staff : null,
                measureRest: cursorTicks === 0 && padPieces.length === 1
              })
            );
          }
        }

        // 输出位于小节末尾的剩余踏板抬起记号
        while (attachPedals && pedalCursor < pedalEvents.length) {
          lines.push(renderPedalDirection(pedalEvents[pedalCursor].type, staves === 2 ? 2 : 1));
          pedalCursor++;
        }
      });

      // Barline (final double bar on last measure)
      const barStyle = mSpec.barline || (mIdx === maxMeasures - 1 ? 'light-heavy' : null);
      if (barStyle) {
        lines.push('      <barline location="right">');
        lines.push(`        <bar-style>${xmlEscape(barStyle)}</bar-style>`);
        lines.push('      </barline>');
      }

      lines.push('    </measure>');
    }

    lines.push('  </part>');
  });

  lines.push('</score-partwise>');
  return `${lines.join('\n')}\n`;
}

function renderClefXml(clef, isPerc) {
  if (isPerc || clef === 'percussion') return '<clef><sign>percussion</sign><line>2</line></clef>';
  if (clef === 'bass') return '<clef><sign>F</sign><line>4</line></clef>';
  if (clef === 'alto') return '<clef><sign>C</sign><line>3</line></clef>';
  if (clef === 'tenor') return '<clef><sign>C</sign><line>4</line></clef>';
  return '<clef><sign>G</sign><line>2</line></clef>';
}

function renderDynamicDirection(dyn, staff) {
  const clean = String(dyn || '').trim().toLowerCase();
  const valid = new Set(['ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff', 'fp', 'sfz', 'rfz']);
  const tag = valid.has(clean) ? `<${clean}/>` : `<other-dynamics>${xmlEscape(clean)}</other-dynamics>`;
  const staffXml = staff ? `\n        <staff>${staff}</staff>` : '';
  return `      <direction placement="below">\n        <direction-type>\n          <dynamics>${tag}</dynamics>\n        </direction-type>${staffXml}\n      </direction>`;
}

function renderPedalDirection(type, staff) {
  const validType = ['start', 'stop', 'change'].includes(type) ? type : 'start';
  const staffXml = staff ? `\n        <staff>${staff}</staff>` : '';
  return `      <direction placement="below">\n        <direction-type>\n          <pedal type="${validType}" line="yes" sign="yes"/>\n        </direction-type>${staffXml}\n      </direction>`;
}

function normalizePedalEvents(pedalSpec, divisions, measureTotalTicks) {
  if (!pedalSpec) return [];
  if (typeof pedalSpec === 'string') {
    return [{ tick: 0, type: pedalSpec }];
  }
  if (Array.isArray(pedalSpec)) {
    return pedalSpec
      .map((item) => {
        if (typeof item === 'string') return { tick: 0, type: item };
        const beat = Number(item.beat ?? 0);
        const tick = Math.max(0, Math.min(measureTotalTicks, Math.round(beat * divisions)));
        return { tick, type: item.type || 'start' };
      })
      .sort((a, b) => a.tick - b.tick);
  }
  return [];
}

function renderRestNoteXml({ duration, type, dots, voice, staff, measureRest = false, fermata = false }) {
  const out = ['      <note>'];
  out.push(measureRest ? '        <rest measure="yes"/>' : '        <rest/>');
  out.push(`        <duration>${duration}</duration>`);
  out.push(`        <voice>${voice}</voice>`);
  if (!measureRest) {
    out.push(`        <type>${type}</type>`);
    for (let i = 0; i < dots; i++) out.push('        <dot/>');
  }
  if (staff) out.push(`        <staff>${staff}</staff>`);
  if (fermata) {
    out.push('        <notations><fermata type="upright"/></notations>');
  }
  out.push('      </note>');
  return out.join('\n');
}

function renderPitchedNoteXml({
  pitch,
  duration,
  type,
  dots,
  voice,
  staff,
  chord,
  ties,
  slur,
  arpeggiate,
  staccato,
  accent,
  tenuto,
  fermata,
  isPercussion
}) {
  const out = ['      <note>'];
  if (chord) out.push('        <chord/>');
  if (isPercussion) {
    out.push('        <unpitched>');
    out.push(`          <display-step>${pitch.step}</display-step>`);
    out.push(`          <display-octave>${pitch.octave}</display-octave>`);
    out.push('        </unpitched>');
  } else {
    out.push('        <pitch>');
    out.push(`          <step>${pitch.step}</step>`);
    if (pitch.alter !== 0) out.push(`          <alter>${pitch.alter}</alter>`);
    out.push(`          <octave>${pitch.octave}</octave>`);
    out.push('        </pitch>');
  }
  out.push(`        <duration>${duration}</duration>`);
  for (const t of ties) {
    out.push(`        <tie type="${t}"/>`);
  }
  out.push(`        <voice>${voice}</voice>`);
  out.push(`        <type>${type}</type>`);
  for (let i = 0; i < dots; i++) out.push('        <dot/>');
  if (staff) out.push(`        <staff>${staff}</staff>`);

  const notations = [];
  for (const t of ties) notations.push(`<tied type="${t}"/>`);
  if (slur === 'start' || slur === 'stop') notations.push(`<slur type="${slur}" number="1"/>`);
  if (arpeggiate) notations.push('<arpeggiate/>');
  if (fermata) notations.push('<fermata type="upright"/>');
  const arts = [];
  if (staccato) arts.push('<staccato/>');
  if (accent) arts.push('<accent/>');
  if (tenuto) arts.push('<tenuto/>');
  if (arts.length > 0) notations.push(`<articulations>${arts.join('')}</articulations>`);

  if (notations.length > 0) {
    out.push(`        <notations>${notations.join('')}</notations>`);
  }

  out.push('      </note>');
  return out.join('\n');
}
