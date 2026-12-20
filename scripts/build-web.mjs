import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_ID } from '../public/js/api.js';
import { LibraryStore } from '../server/library-store.mjs';
import { GM_INSTRUMENTS } from '../server/musicxml-tools.mjs';
import { SoundFontManager, SYNTH_PRESETS } from '../server/soundfont-manager.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const bank = 'FluidR3Mono_GM.sf3';
const bankSha256 = 'cfcd66d89e8386823400eca64934b14fbea7bf48ba1f00d21189af1262794ec2';

// 只发布明确指定的曲目。保留本地的插件分配、原始采样和来源信息，不把它们放进静态站点。
function addLibraryScore(store, id, copy) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || id === DEMO_ID) throw Error('曲目标识无效');
  const meta = store.getScore(id);
  if (!meta || meta.isPreset || !meta.parts.length) throw Error(`未找到本地曲目 ${id}`);
  const prefix = 'scores/' + id;
  const base = path.join(store.libraryDir, id);
  const publish = file => {
    const source = store.resolveScoreFile(id, file);
    if (!source || fs.realpathSync(source) !== path.join(fs.realpathSync(store.libraryDir), id, file)) {
      throw Error(`曲目文件不存在或不在曲目目录中 ${id}/${file}`);
    }
    copy(prefix + '/' + file, source);
    return '/' + prefix + '/' + file;
  };
  if (!/^(full_)?score\.musicxml$/.test(meta.fullScorePath)) throw Error('总谱文件名无效');
  const { title, subtitleCn, subtitleEn, composer, arranger, arrangerLabel, totalMeasures,
    initialTempo, keySignature, timeSignature, durationSeconds, sections } = meta;
  const score = {
    id, title, subtitleCn, subtitleEn, composer, arranger, arrangerLabel, totalMeasures,
    measureCount: totalMeasures, initialTempo, keySignature, timeSignature, durationSeconds, sections,
    fullScoreUrl: publish(meta.fullScorePath),
    parts: meta.parts.map(part => {
      if (!/^parts\/[a-zA-Z0-9_-]+\.musicxml$/.test(part.scorePath)) throw Error('分谱文件名无效');
      const { id, slug, name, instrumentFamily, gmProgram, channel, staves, isPercussion,
        color, defaultVolume, mix } = part;
      return { id, slug, name, instrumentFamily, gmProgram, channel, staves, isPercussion,
        color, defaultVolume, scoreUrl: publish(part.scorePath),
        mix: mix && { expressionDb: mix.expressionDb, soundFontDb: mix.soundFontDb } };
    }),
  };
  if (meta.midiPath === 'playback.mid') score.midiUrl = publish('playback.mid');
  if (meta.prebuiltSystems && score.parts.length === 1) {
    score.prebuiltSystems = true;
    score.timingUrl = publish('timing.json');
    publish('systems/manifest.json');
    const { systems } = JSON.parse(fs.readFileSync(path.join(base, 'systems/manifest.json'), 'utf8'));
    for (const { file } of systems) {
      if (!/^sys-\d+\.musicxml$/.test(file)) throw Error('分行乐谱文件名无效');
      publish('systems/' + file);
    }
  }
  return score;
}

// 默认仍只构建示范谱，不自动扫描或发布私人曲库。
export function buildWeb(out, root = project, { stage = false, scoreIds = [] } = {}) {
  const source = path.join(root, 'public');
  const target = name => path.join(out, name);
  const read = name => fs.readFileSync(path.join(source, name), 'utf8');
  const copy = (name, from = path.join(source, name)) => {
    fs.mkdirSync(path.dirname(target(name)), { recursive: true });
    fs.copyFileSync(from, target(name), fs.constants.COPYFILE_EXCL);
  };
  const fontPath = path.join(root, 'soundfonts', bank);
  if (fs.existsSync(fontPath) &&
      createHash('sha256').update(fs.readFileSync(fontPath)).digest('hex') !== bankSha256) {
    throw new Error('默认音库与原版校验值不同，已停止发布。');
  }
  // 使用全新目录，防止旧版文件或其他曲谱被一起发布。
  fs.mkdirSync(out);
  for (const [dir, pattern] of [['js', /\.js$/], ['styles', /\.css$/], ['fonts', /\.(woff2|ttf)$/]]) {
    for (const entry of fs.readdirSync(path.join(source, dir), { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.startsWith('.') && pattern.test(entry.name)) {
        copy(dir + '/' + entry.name);
      }
    }
  }
  copy('vendor/opensheetmusicdisplay.min.js');
  copy('vendor/spessasynth_lib/index.js');
  copy('vendor/spessasynth_lib/spessasynth_processor.min.js');
  const score = 'scores/' + DEMO_ID;
  const meta = JSON.parse(read(score + '/meta.json'));
  const { systems } = JSON.parse(read(score + '/systems/manifest.json'));
  for (const part of ['score.musicxml', 'parts/piano.musicxml', 'playback.mid', 'timing.json', 'systems/manifest.json']) {
    copy(score + '/' + part);
  }
  for (const { file } of systems) {
    if (!/^sys-\d+\.musicxml$/.test(file)) throw new Error('预置乐谱分行文件名无效');
    copy(score + '/systems/' + file);
  }
  const catalog = {
    scores: [{
      ...meta, isPreset: true, fullScoreUrl: '/' + score + '/score.musicxml',
      midiUrl: '/' + score + '/playback.mid',
      parts: meta.parts.map(part => ({ ...part, scoreUrl: '/' + score + '/parts/piano.musicxml' }))
    }],
    instruments: GM_INSTRUMENTS,
    soundfonts: { installed: [], defaultSoundFont: null },
    synth: SYNTH_PRESETS, presets: {}
  };
  if (scoreIds.length) {
    const store = new LibraryStore(root);
    for (const id of new Set(scoreIds)) catalog.scores.push(addLibraryScore(store, id, copy));
  }
  if (fs.existsSync(fontPath)) {
    copy('soundfonts/' + bank, fontPath);
    copy('soundfonts/FluidR3Mono_License.txt', path.join(root, 'docs/licenses/FluidR3Mono_License.md'));
    const data = new SoundFontManager(out).getSoundFontPresets(bank);
    catalog.soundfonts.installed.push(data.soundfont);
    catalog.soundfonts.defaultSoundFont = data.soundfont;
    catalog.presets[bank] = data;
  }
  fs.writeFileSync(target('catalog.json'), JSON.stringify(catalog));
  fs.writeFileSync(target('favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#f9f2ef"/><path d="M5 20h22v7H5z" fill="#282427"/><path d="M18 16V5l8 3v3l-6-2v8a4 3 0 1 1-2-1" fill="#a63f5c"/></svg>');
  fs.writeFileSync(target('index.html'), read('index.html')
    .replace(/<p [^>]*id="uploadHint"[^>]*>[^<]*<\/p>/, '')
    .replace('<html lang="zh-CN">', stage
      ? '<html lang="zh-CN" data-edition="web" data-stage="1">'
      : '<html lang="zh-CN" data-edition="web">')
    .replace('/favicon.ico', '/favicon.svg'));
  return catalog;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const scoreIds = process.argv.slice(2).filter(arg => arg.startsWith('--score=')).map(arg => arg.slice(8));
  const catalog = buildWeb(path.join(project, 'dist'), project, { stage:process.argv.includes("--stage"), scoreIds });
  console.log(`dist/ 已生成，预置曲目 ${catalog.scores.length} 首，SoundFont ${catalog.soundfonts.installed.length} 个。`);
}
