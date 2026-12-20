/**
 * 后端集成测试覆盖健康检查、曲库管理、乐谱导入、分谱、MIDI 与本地音色库。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { createApp } from '../server/app.mjs';
import { encodeMidiBuffer, parseMidiBuffer } from '../server/midi-binary.mjs';
import { compileScoreJsonToMusicXml, validateMusicXml } from '../server/musicxml-tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

// 构建用于测试压缩乐谱导入的最小 ZIP 文件。
function buildMiniZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data, deflate = true } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const compBuf = deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = deflate ? 8 : 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(0, 14);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, compBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(0, 16);
    ch.writeUInt32LE(compBuf.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildMultipartBody(fields, files) {
  const boundary = '----AstraTestBoundary7e4b2a';
  const parts = [];
  for (const [k, v] of Object.entries(fields || {})) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        'utf8'
      )
    );
  }
  for (const f of files || []) {
    const encoded = encodeURIComponent(f.filename);
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.fieldName || 'file'}"; filename="${f.filename}"; filename*=UTF-8''${encoded}\r\nContent-Type: ${f.contentType || 'application/octet-stream'}\r\n\r\n`,
        'utf8'
      )
    );
    parts.push(Buffer.isBuffer(f.buffer) ? f.buffer : Buffer.from(f.buffer));
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(parts)
  };
}

// 仅在临时目录中写入曲库数据，使用系统分配的独立端口。
describe('Astra Score Studio 后端集成测试', () => {
  let tempRoot;
  let app;
  let baseUrl;

  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-backend-test-'));

    // 预置曲的隐藏和恢复只在临时副本中验证。
    fs.mkdirSync(path.join(tempRoot, 'public'), { recursive: true });
    fs.cpSync(path.join(PROJECT_ROOT, 'public', 'scores'), path.join(tempRoot, 'public', 'scores'), { recursive: true });
    fs.symlinkSync(path.join(PROJECT_ROOT, 'public', 'vendor'), path.join(tempRoot, 'public', 'vendor'), 'junction');
    fs.symlinkSync(path.join(PROJECT_ROOT, 'soundfonts'), path.join(tempRoot, 'soundfonts'), 'junction');
    app = createApp({ rootDir: tempRoot });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    app.server.closeAllConnections?.();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  });

  it('健康检查返回服务状态、本地曲目和音库信息', async () => {
    const res = await fetch(baseUrl + '/api/health');
    assert.equal(res.status, 200);
    const health = await res.json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'astra-score-studio');
    assert.ok(Number.isFinite(Date.parse(health.timestamp)));
    assert.deepEqual(health.capabilities, { nodeVersion: process.version });
    assert.ok(health.soundfontsInstalled >= 1);
    assert.match(health.defaultSoundFont.url, /^\/soundfonts\//);
    assert.ok(health.scoresCount >= 1);
    const library = await (await fetch(baseUrl + '/api/scores')).json();
    assert.equal(health.scoresCount, library.scores.length);
  });

  it('未知 API 路径返回 JSON 格式的 404', async () => {
    for (const method of ['GET', 'POST']) {
      const res = await fetch(baseUrl + '/api/not-registered', { method });
      assert.equal(res.status, 404);
      assert.match(res.headers.get('content-type'), /^application\/json/);
      assert.match((await res.json()).error, /未知的 API 路径/);
    }
  });

  it('保留 82 小节预置钢琴独奏，移除四重奏预置，验证 MIDI 回放与安全路径保护', async () => {
    const listRes = await fetch(`${baseUrl}/api/scores`);
    assert.equal(listRes.status, 200);
    const { scores } = await listRes.json();
    const piano = scores.find((s) => s.id === 'five-centimeters-piano');
    assert.ok(piano, '应包含预置钢琴独奏');
    assert.ok(!scores.some((s) => s.id === 'five-centimeters-quartet'));
    assert.equal((await fetch(`${baseUrl}/api/scores/five-centimeters-quartet`)).status, 404);
    assert.equal(piano.totalMeasures, 82);
    assert.ok(piano.sections.length >= 5, `钢琴独奏应包含完整段落（实际 ${piano.sections.length}）`);
    assert.equal(piano.subtitleCn, '秒速五厘米');
    assert.equal(piano.subtitleEn, '5 Centimeters per Second');

    // 验证钢琴独奏 MIDI 文件包含真实音符与 CC64 延音踏板
    const midiRes = await fetch(`${baseUrl}${piano.midiUrl}`);
    assert.equal(midiRes.status, 200);
    const midiBuf = Buffer.from(await midiRes.arrayBuffer());
    const parsedMidi = parseMidiBuffer(midiBuf);
    const totalNotes = parsedMidi.tracks.reduce((sum, t) => sum + t.notes.length, 0);
    const totalCC64 = parsedMidi.tracks.reduce(
      (sum, t) => sum + t.controlChanges.filter((c) => c.controller === 64).length,
      0
    );
    assert.ok(totalNotes > 200, `钢琴独奏应有丰富音符（实际 ${totalNotes}）`);
    assert.ok(totalCC64 > 20, `钢琴独奏应包含真实 CC64 延音踏板事件（实际 ${totalCC64}）`);

    // 目录穿越防护与预置曲可逆删除 / 恢复闭环
    const travRes = await fetch(`${baseUrl}/api/scores/five-centimeters-piano/files/../../package.json`);
    assert.ok(travRes.status === 404 || travRes.status === 403);

    const delPresetRes = await fetch(`${baseUrl}/api/scores/${piano.id}`, { method: 'DELETE' });
    assert.equal(delPresetRes.status, 200);
    const delPresetJson = await delPresetRes.json();
    assert.equal(delPresetJson.ok, true);
    assert.equal(delPresetJson.isPreset, true);
    assert.equal(delPresetJson.hidden, true);
    assert.equal(delPresetJson.hiddenPresetsCount, 1);

    // 隐藏后不再出现在列表和详情中，但磁盘只读源文件仍完好
    const afterDelList = await (await fetch(`${baseUrl}/api/scores`)).json();
    assert.ok(!afterDelList.scores.some((s) => s.id === piano.id));
    assert.equal(afterDelList.hiddenPresetsCount, 1);
    const hiddenGetRes = await fetch(`${baseUrl}/api/scores/${piano.id}`);
    assert.equal(hiddenGetRes.status, 404);
    assert.ok(
      fs.existsSync(path.join(tempRoot, 'public', 'scores', piano.id, 'meta.json')),
      '预置曲隐藏不得破坏磁盘源文件'
    );

    // 后端恢复接口不应重新创建已移除的示范曲。
    const restoreRes = await fetch(`${baseUrl}/api/scores/restore-presets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(restoreRes.status, 200);
    const restoreJson = await restoreRes.json();
    assert.equal(restoreJson.ok, true);
    assert.deepEqual(restoreJson.restoredIds, [piano.id]);
    assert.equal(restoreJson.hiddenPresetsCount, 0);
    assert.ok(restoreJson.scores.some((s) => s.id === piano.id));
    assert.ok(!restoreJson.scores.some((s) => s.id === 'five-centimeters-quartet'));
  });

  it('上传 .musicxml / .mxl (ZIP) / .mid 自动转换、拆分独立分谱与删除', async () => {
    // 临时生成四个声部的练习谱，验证导入和分谱，不向应用预置额外曲目。
    const quartetXml = compileScoreJsonToMusicXml({
      title: '分谱测试', subtitleCn: '测试组曲', subtitleEn: 'Test Suite',
      parts: ['Piano', 'Violin', 'Cello', 'Flute'].map((name, i) => ({
        id: `P${i + 1}`, name, channel: i, gmProgram: [0, 40, 42, 73][i],
        staves: i === 0 ? 2 : 1,
        measures: Array.from({ length: 24 }, (_, m) => ({
          rehearsal: i === 0 && m === 0 ? 'A' : undefined,
          notes: [{ pitch: ['C4', 'E4', 'G3', 'C5'][i], duration: 4 }]
        }))
      }))
    });

    // 上传中文文件名 .musicxml
    const mpXml = buildMultipartBody(
      { title: '上传测试四重奏' },
      [{ fieldName: 'file', filename: '测试四重奏.musicxml', contentType: 'application/xml', buffer: Buffer.from(quartetXml, 'utf8') }]
    );
    const upXmlRes = await fetch(`${baseUrl}/api/scores/upload`, {
      method: 'POST',
      headers: { 'Content-Type': mpXml.contentType },
      body: mpXml.body
    });
    assert.equal(upXmlRes.status, 201);
    const upXmlJson = await upXmlRes.json();
    assert.equal(upXmlJson.score.parts.length, 4);
    assert.equal(upXmlJson.score.totalMeasures, 24);
    assert.equal(upXmlJson.score.subtitleCn, '测试组曲', '导出/上传含 source-cn 的 MusicXML 应保留歌曲出处');
    assert.equal(upXmlJson.score.subtitleEn, 'Test Suite');
    assert.ok(upXmlJson.score.midiUrl);
    for (const part of upXmlJson.score.parts) {
      assert.ok(part.scoreUrl, `乐器 ${part.slug} 必须有独立 scoreUrl`);
      const pRes = await fetch(`${baseUrl}${part.scoreUrl}`);
      assert.equal(pRes.status, 200);
      const xml = await pRes.text();
      assert.equal(validateMusicXml(xml).valid, true);
      assert.equal((xml.match(/<score-part\b/gi) || []).length, 1);
      assert.ok(xml.includes('<rehearsal'), `独立分谱 ${part.slug} 应保留主谱排练号`);
    }

    // 上传压缩 .mxl 文件
    const mxlZip = buildMiniZip([
      {
        name: 'META-INF/container.xml',
        data: `<?xml version="1.0"?><container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>`
      },
      { name: 'score.musicxml', data: quartetXml }
    ]);
    const mpMxl = buildMultipartBody(
      {},
      [{ fieldName: 'file', filename: 'compressed-quartet.mxl', buffer: mxlZip }]
    );
    const upMxlRes = await fetch(`${baseUrl}/api/scores/upload`, {
      method: 'POST',
      headers: { 'Content-Type': mpMxl.contentType },
      body: mpMxl.body
    });
    assert.equal(upMxlRes.status, 201);
    const upMxlJson = await upMxlRes.json();
    assert.equal(upMxlJson.score.parts.length, 4);

    // 上传多轨 .mid（钢琴 + 小提琴）
    const midiBuf = encodeMidiBuffer({
      ppq: 480,
      tempos: [{ tick: 0, bpm: 72 }],
      timeSignatures: [{ tick: 0, numerator: 4, denominator: 4 }],
      keySignatures: [{ tick: 0, fifths: 3, mode: 'major' }],
      tracks: [
        {
          name: 'Piano',
          channel: 0,
          program: 0,
          controlChanges: [
            { tick: 0, controller: 64, value: 127 },
            { tick: 1900, controller: 64, value: 0 }
          ],
          notes: [
            { midi: 45, startTick: 0, durationTicks: 960, velocity: 72 },
            { midi: 69, startTick: 0, durationTicks: 960, velocity: 84 },
            { midi: 73, startTick: 960, durationTicks: 960, velocity: 82 }
          ]
        },
        {
          name: 'Violin',
          channel: 1,
          program: 40,
          notes: [
            { midi: 76, startTick: 0, durationTicks: 1920, velocity: 80 }
          ]
        }
      ]
    });
    const mpMid = buildMultipartBody(
      { title: '导入MIDI测试' },
      [{ fieldName: 'file', filename: 'duet.mid', contentType: 'audio/midi', buffer: midiBuf }]
    );
    const upMidRes = await fetch(`${baseUrl}/api/scores/upload`, {
      method: 'POST',
      headers: { 'Content-Type': mpMid.contentType },
      body: mpMid.body
    });
    assert.equal(upMidRes.status, 201);
    const upMidJson = await upMidRes.json();
    assert.equal(upMidJson.score.parts.length, 2);
    assert.equal(upMidJson.score.parts[0].staves, 2, '钢琴轨应自动生成双行大谱表');
    assert.equal(upMidJson.score.subtitleCn, '', '无明确来源的上传 MIDI 副标题应置空');
    assert.equal(upMidJson.score.subtitleEn, '', '无明确来源的上传 MIDI 英文副标题应置空');
    assert.equal(upMidJson.score.composer, '', '未标注作曲人的上传 MIDI composer 应置空而非 Unknown Composer');
    assert.equal(upMidJson.score.arranger, '', '无改编者的上传 MIDI arranger 应置空');

    // 验证可永久删除上传曲目
    const delRes = await fetch(`${baseUrl}/api/scores/${encodeURIComponent(upMidJson.score.id)}`, {
      method: 'DELETE'
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.isPreset, false);
    assert.equal(delJson.hidden, false);
    const afterUserDel = await fetch(`${baseUrl}/api/scores/${encodeURIComponent(upMidJson.score.id)}`);
    assert.equal(afterUserDel.status, 404);
  });

  it('乐谱上传拒绝音频文件，曲库保持不变', async () => {
    const listIds = async () => {
      const res = await fetch(baseUrl + '/api/scores');
      assert.equal(res.status, 200);
      return (await res.json()).scores.map((score) => score.id).sort();
    };
    const beforeUpload = await listIds();
    for (const [filename, contentType] of [['sample.wav', 'audio/wav'], ['sample.mp3', 'audio/mpeg']]) {
      const upload = buildMultipartBody({}, [{ filename, contentType, buffer: Buffer.from('sample') }]);
      const res = await fetch(baseUrl + '/api/scores/upload', {
        method: 'POST',
        headers: { 'Content-Type': upload.contentType },
        body: upload.body
      });
      assert.equal(res.status, 400);
      const result = await res.json();
      assert.equal(result.ok, false);
      assert.match(result.error, /不支持的乐谱文件格式/);
      assert.ok(result.error.includes(path.extname(filename)));
    }
    assert.deepEqual(await listIds(), beforeUpload);
  });

  it('开源 SoundFont 目录、Range 校验与自包含前端 AudioWorklet 依赖校验', async () => {
    const sfRes = await fetch(`${baseUrl}/api/soundfonts`);
    assert.equal(sfRes.status, 200);
    const sfJson = await sfRes.json();
    assert.ok(sfJson.installedCount >= 1);
    const fluid = sfJson.catalog.find((c) => c.id === 'fluidr3-mono-gm');
    assert.equal(fluid.installed, true);

    // 验证 Range 请求返回 206 且为 RIFF/sfbk 有效头
    const rangeRes = await fetch(`${baseUrl}${fluid.url}`, {
      headers: { Range: 'bytes=0-11' }
    });
    assert.equal(rangeRes.status, 206);
    const head = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(head.toString('ascii', 0, 4), 'RIFF');
    assert.equal(head.toString('ascii', 8, 12), 'sfbk');

    // 验证自包含 spessasynth_lib bundle 无裸模块导入
    const spessaRes = await fetch(`${baseUrl}/vendor/spessasynth_lib/index.js`);
    assert.equal(spessaRes.status, 200);
    const spessaCode = await spessaRes.text();
    assert.ok(spessaCode.length > 500_000);
    assert.ok(!/from\s+["']spessasynth_core["']/.test(spessaCode), 'spessasynth_lib bundle 不得残留裸模块导入');

    const workletRes = await fetch(`${baseUrl}/vendor/spessasynth_lib/spessasynth_processor.min.js`);
    assert.equal(workletRes.status, 200);
  });
});
