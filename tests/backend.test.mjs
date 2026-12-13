/**
 * Astra Score Studio — 后端全链路自动化集成测试（Node.js 原生 node:test）
 * 覆盖：
 * 1. 健康检查、OpenAI 兼容配置持久化与 API Key 零泄露校验
 * 2. 预置示范曲（钢琴独奏 32 小节 + 四重奏 24 小节 4 独立分谱）与目录穿越防护
 * 3. .musicxml / .mxl (ZIP) / .mid 上传、自动拆独立分谱与双向 MIDI 转换
 * 4. OpenAI 兼容 /v1/chat/completions 流式 SSE、reasoning_content、参数不兼容自动降级与 /v1/responses 协议
 * 5. 本地真实 WAV 音频上传 -> FFmpeg + Python DSP 声学分析 -> AI 扒谱与 dsp_only 离线模式
 * 6. 运行中 interrupt 立即中止 & 多轮 steer 纠偏修订并自动更新曲库
 * 7. SoundFont 音库目录、Range 分片读取与自包含前端依赖校验
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { createApp } from '../server/app.mjs';
import { encodeMidiBuffer, parseMidiBuffer } from '../server/midi-binary.mjs';
import { validateMusicXml } from '../server/musicxml-tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

/* ---------------------------------------------------------------------------
 * 测试辅助：构建最小合法 ZIP (.mxl) / WAV 音频 / Multipart 请求 / SSE 读取器
 * --------------------------------------------------------------------------- */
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

function buildTestWavAMajor(durationSec = 4, sampleRate = 22050) {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  // 4 秒 A 大调四和弦进行（A -> F#m -> D -> E）
  const chords = [
    [220.0, 277.18, 329.63, 440.0, 554.37],
    [185.0, 220.0, 277.18, 369.99, 440.0],
    [146.83, 220.0, 293.66, 369.99, 587.33],
    [164.81, 246.94, 329.63, 415.3, 659.25]
  ];

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const chord = chords[Math.min(chords.length - 1, Math.floor(t))];
    const localT = t - Math.floor(t);
    const env = Math.exp(-2.2 * localT) * Math.min(1, localT / 0.02);
    let sample = 0;
    for (const freq of chord) {
      sample += Math.sin(2 * Math.PI * freq * t);
    }
    sample = (sample / chord.length) * env * 0.75;
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(sample * 32767))), 44 + i * 2);
  }
  return buf;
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

async function collectSseUntilTerminal(url, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('SSE 收集超时')), timeoutMs);
  const events = [];

  try {
    const res = await fetch(url, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let curEvent = 'message';
    let dataLines = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line === '') {
          if (dataLines.length > 0) {
            const raw = dataLines.join('\n');
            let data = raw;
            try {
              data = JSON.parse(raw);
            } catch {
              // ignore
            }
            events.push({ event: curEvent, data });
            const isTerminal =
              curEvent === 'done' ||
              curEvent === 'error' ||
              (curEvent === 'status' && ['completed', 'failed', 'interrupted'].includes(data?.status));
            curEvent = 'message';
            dataLines = [];
            if (isTerminal) {
              controller.abort();
              return events;
            }
          }
          continue;
        }
        if (line.startsWith('event:')) curEvent = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
    }
  } catch (err) {
    if (!controller.signal.aborted) throw err;
  } finally {
    clearTimeout(timer);
  }
  return events;
}

/* ---------------------------------------------------------------------------
 * 模拟标准 OpenAI 兼容 API 网关（支持 /v1/models, /v1/chat/completions, /v1/responses）
 * --------------------------------------------------------------------------- */
function buildMockScoreSpec({ includeCello = false, title = 'Sakura Etude' } = {}) {
  const parts = [
    {
      id: 'P1',
      slug: 'piano',
      name: '钢琴',
      gmProgram: 0,
      channel: 0,
      staves: 2,
      clef: 'grand',
      measures: [
        {
          number: 1,
          tempo: 68,
          tempoText: 'Dolce',
          dynamic: 'mp',
          pedal: [{ beat: 0, type: 'start' }, { beat: 3.75, type: 'stop' }],
          rh: [
            { pitch: ['A4', 'C#5', 'E5'], duration: 2, arpeggiate: true },
            { pitch: 'F#5', duration: 1 },
            { pitch: 'E5', duration: 1 }
          ],
          lh: [
            { pitch: 'A2', duration: 1 },
            { pitch: 'E3', duration: 1 },
            { pitch: 'A3', duration: 2 }
          ]
        },
        {
          number: 2,
          rehearsal: 'A',
          dynamic: 'mf',
          pedal: [{ beat: 0, type: 'start' }, { beat: 3.9, type: 'stop' }],
          rh: [{ pitch: ['A4', 'C#5', 'E5', 'A5'], duration: 4, fermata: true }],
          lh: [{ pitch: ['A1', 'E2', 'A2'], duration: 4, fermata: true }]
        }
      ]
    },
    {
      id: 'P2',
      slug: 'violin',
      name: '小提琴',
      gmProgram: 40,
      channel: 1,
      staves: 1,
      clef: 'treble',
      measures: [
        {
          number: 1,
          notes: [
            { pitch: 'E5', duration: 2 },
            { pitch: 'F#5', duration: 1 },
            { pitch: 'E5', duration: 1 }
          ]
        },
        {
          number: 2,
          notes: [{ pitch: 'A5', duration: 4, fermata: true }]
        }
      ]
    }
  ];

  if (includeCello) {
    parts.push({
      id: 'P3',
      slug: 'cello',
      name: '大提琴',
      gmProgram: 42,
      channel: 2,
      staves: 1,
      clef: 'bass',
      measures: [
        { number: 1, notes: [{ pitch: 'A2', duration: 2 }, { pitch: 'E3', duration: 2 }] },
        { number: 2, notes: [{ pitch: 'A2', duration: 4, fermata: true }] }
      ]
    });
  }

  return {
    title,
    subtitleCn: '单曲',
    subtitleEn: 'None',
    composer: 'Test Composer',
    arranger: 'gpt-6.3-astra / Astra Score Studio',
    divisions: 8,
    key: { fifths: 3, mode: 'major' },
    time: { beats: 4, beatType: 4 },
    tempo: 68,
    sections: [
      { name: '前奏', startMeasure: 1, endMeasure: 1 },
      { name: 'A段', rehearsal: 'A', startMeasure: 2, endMeasure: 2 }
    ],
    parts
  };
}

function createMockOpenAiServer() {
  const capturedRequests = [];
  let rejectReasoningOnce = false;
  let slowMode = false;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let bodyJson = null;
    try {
      bodyJson = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      // ignore
    }

    capturedRequests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization || '',
      body: bodyJson
    });

    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'gpt-6.3-astra', owned_by: 'openai-compatible' },
            { id: 'gpt-4o-mini', owned_by: 'openai-compatible' }
          ]
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      if (rejectReasoningOnce && bodyJson?.reasoning_effort) {
        rejectReasoningOnce = false;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }));
        return;
      }

      const sysText = (bodyJson?.messages || [])
        .filter((m) => m.role === 'system')
        .map((m) => String(m.content || ''))
        .join('\n');
      const userPromptText = (bodyJson?.messages || [])
        .filter((m) => m.role === 'user')
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n');

      let content;
      let reasoningText = '先确定 A 大调前奏织体与小提琴声部对位。';
      if (sysText.includes('上下文压缩引擎')) {
        reasoningText = '提炼音乐共识要点并丢弃冗余对话。';
        content = '### 压缩共识\n- 调性：A 大调 4/4 拍，约 64 BPM\n- 乐器：钢琴 + 小提琴 + 大提琴\n- 细节：前奏柔和揉弦与延音踏板留白';
      } else if (sysText.includes('制谱与编配协作顾问') && !userPromptText.includes('直接输出完整乐谱')) {
        reasoningText = '梳理用户的编配风格偏好，给出精炼建议。';
        content = '推荐采用 **A 大调 4/4 拍（64 BPM）**，前奏以钢琴分解和弦铺底，随后引入小提琴主旋律与大提琴低音衬托。确认后点击「开始扒谱」即可生成完整总谱与独立分谱。';
      } else {
        const includeCello = userPromptText.includes('大提琴') || userPromptText.includes('cello');
        const spec = buildMockScoreSpec({ includeCello });
        content = `已完成编配分析，以下是完整乐谱蓝图：\n\n\`\`\`json\n${JSON.stringify(spec, null, 2)}\n\`\`\``;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache'
      });

      if (slowMode) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '正在分析音频与织体...' } }] })}\n\n`
        );
        const interval = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(interval);
            return;
          }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '.' } }] })}\n\n`);
        }, 120);
        interval.unref?.();
        res.on('close', () => clearInterval(interval));
        return;
      }

      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoningText } }] })}\n\n`
      );
      // 分片推送内容，测试 SSE 流式拼接
      const step = 120;
      for (let i = 0; i < content.length; i += step) {
        const piece = content.slice(i, i + step);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`
        );
      }
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 180, completion_tokens: 320, total_tokens: 500 } })}\n\n`
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/responses') {
      const spec = buildMockScoreSpec({ includeCello: false, title: 'Responses API Etude' });
      const content = `\`\`\`json\n${JSON.stringify(spec, null, 2)}\n\`\`\``;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: 'Responses 协议推理完成。' })}\n\n`
      );
      res.write(
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: content })}\n\n`
      );
      res.write(
        `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 120, output_tokens: 240, total_tokens: 360 } } })}\n\n`
      );
      res.end();
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  return {
    server,
    capturedRequests,
    setRejectReasoningOnce: (v) => {
      rejectReasoningOnce = v;
    },
    setSlowMode: (v) => {
      slowMode = v;
    }
  };
}

/* ===========================================================================
 * 测试主体（使用隔离临时根，复制/复用只读资产，绝不污染工作区 data/）
 * =========================================================================== */
describe('Astra Score Studio 后端全链路集成测试', () => {
  let tempRoot;
  let app;
  let baseUrl;
  let mockAi;
  let mockAiBaseUrl;

  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-backend-test-'));

    // 将预置乐谱、脚本、音库与前端 vendor 链接到隔离测试目录（仅 data/ 独立写入）
    fs.mkdirSync(path.join(tempRoot, 'public'), { recursive: true });
    fs.symlinkSync(path.join(PROJECT_ROOT, 'public', 'scores'), path.join(tempRoot, 'public', 'scores'), 'junction');
    fs.symlinkSync(path.join(PROJECT_ROOT, 'public', 'vendor'), path.join(tempRoot, 'public', 'vendor'), 'junction');
    fs.symlinkSync(path.join(PROJECT_ROOT, 'scripts'), path.join(tempRoot, 'scripts'), 'junction');
    fs.symlinkSync(path.join(PROJECT_ROOT, 'soundfonts'), path.join(tempRoot, 'soundfonts'), 'junction');
    fs.symlinkSync(path.join(PROJECT_ROOT, 'references'), path.join(tempRoot, 'references'), 'junction');

    mockAi = createMockOpenAiServer();
    await new Promise((resolve) => mockAi.server.listen(0, '127.0.0.1', resolve));
    const mockPort = mockAi.server.address().port;
    mockAiBaseUrl = `http://127.0.0.1:${mockPort}/v1`;

    app = createApp({ rootDir: tempRoot });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    app.server.closeAllConnections?.();
    mockAi.server.closeAllConnections?.();
    await new Promise((resolve) => app.server.close(resolve));
    await new Promise((resolve) => mockAi.server.close(resolve));
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('1. 健康检查、OpenAI 兼容配置持久化与 API Key 严格脱敏', async () => {
    const secretKey = 'astra-mock-key-never-leak-8899';

    // 更新配置指向本地 mock OpenAI 端点
    const putRes = await fetch(`${baseUrl}/api/ai/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: mockAiBaseUrl,
        apiKey: secretKey,
        model: 'gpt-6.3-astra',
        reasoningEffort: 'medium',
        apiMode: 'chat_completions'
      })
    });
    assert.equal(putRes.status, 200);
    const putText = await putRes.text();
    assert.ok(!putText.includes(secretKey), 'PUT /api/ai/config 不得回显明文 API Key');
    const putJson = JSON.parse(putText);
    assert.equal(putJson.config.hasApiKey, true);
    assert.equal(putJson.config.model, 'gpt-6.3-astra');
    assert.equal(putJson.config.reasoningEffort, 'medium');

    // 验证 /api/health 探活与零密钥泄露
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.ok(!healthText.includes(secretKey), '/api/health 不得泄露明文 API Key');
    const health = JSON.parse(healthText);
    assert.equal(health.ok, true);
    assert.equal(health.ai.ok, true);
    assert.equal(health.ai.provider, 'openai-compatible');
    assert.equal(health.ai.modelAvailable, true);
    assert.equal(health.defaultModel, 'gpt-6.3-astra');
    assert.equal(health.reasoningEffort, 'medium');
    assert.ok(health.soundfontsInstalled >= 1);
    assert.ok(health.scoresCount >= 2);
    assert.equal(health.capabilities.ffmpegAvailable, true);
    assert.equal(health.capabilities.pythonAvailable, true);

    // 验证 /api/ai/models
    const modelsRes = await fetch(`${baseUrl}/api/ai/models`);
    assert.equal(modelsRes.status, 200);
    const modelsData = await modelsRes.json();
    assert.equal(modelsData.count, 2);
    assert.equal(modelsData.models[0].id, 'gpt-6.3-astra');
  });

  it('2. 预置双示范曲、四重奏独立分谱、MIDI 回放与安全路径保护', async () => {
    const listRes = await fetch(`${baseUrl}/api/scores`);
    assert.equal(listRes.status, 200);
    const { scores } = await listRes.json();
    const piano = scores.find((s) => s.id === 'five-centimeters-piano');
    const quartet = scores.find((s) => s.id === 'five-centimeters-quartet');
    assert.ok(piano, '应包含预置钢琴独奏');
    assert.ok(quartet, '应包含预置四重奏');
    assert.ok(piano.totalMeasures >= 28, `钢琴独奏应至少 28 小节（实际 ${piano.totalMeasures}）`);
    assert.ok(piano.sections.length >= 5, `钢琴独奏应包含完整段落（实际 ${piano.sections.length}）`);
    assert.equal(quartet.totalMeasures, 24);
    assert.equal(quartet.parts.length, 4);
    assert.equal(piano.subtitleCn, '秒速五厘米');
    assert.equal(piano.subtitleEn, '5 Centimeters per Second');
    assert.equal(quartet.subtitleCn, '秒速五厘米', '四重奏来源信息应仅保留出处作品名');
    assert.equal(quartet.subtitleEn, '5 Centimeters per Second', '四重奏来源信息不应混入编配形式');

    // 验证四重奏 4 份独立分解谱均可单独拉取、语法合法且只含对应声部
    for (const part of quartet.parts) {
      assert.ok(part.scoreUrl, `乐器 ${part.slug} 必须有独立 scoreUrl`);
      const pRes = await fetch(`${baseUrl}${part.scoreUrl}`);
      assert.equal(pRes.status, 200);
      const xml = await pRes.text();
      assert.equal(validateMusicXml(xml).valid, true);
      const scorePartMatches = xml.match(/<score-part\b/gi) || [];
      assert.equal(scorePartMatches.length, 1, `独立分谱 ${part.slug} 应仅包含 1 个 score-part`);
      assert.ok(xml.includes('<rehearsal'), `独立分谱 ${part.slug} 应保留主谱排练号`);
    }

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

    const delPresetRes = await fetch(`${baseUrl}/api/scores/five-centimeters-quartet`, { method: 'DELETE' });
    assert.equal(delPresetRes.status, 200);
    const delPresetJson = await delPresetRes.json();
    assert.equal(delPresetJson.ok, true);
    assert.equal(delPresetJson.isPreset, true);
    assert.equal(delPresetJson.hidden, true);
    assert.equal(delPresetJson.hiddenPresetsCount, 1);

    // 隐藏后不再出现在列表和详情中，但磁盘只读源文件仍完好
    const afterDelList = await (await fetch(`${baseUrl}/api/scores`)).json();
    assert.ok(!afterDelList.scores.some((s) => s.id === 'five-centimeters-quartet'));
    assert.equal(afterDelList.hiddenPresetsCount, 1);
    const hiddenGetRes = await fetch(`${baseUrl}/api/scores/five-centimeters-quartet`);
    assert.equal(hiddenGetRes.status, 404);
    assert.ok(
      fs.existsSync(path.join(PROJECT_ROOT, 'public', 'scores', 'five-centimeters-quartet', 'meta.json')),
      '预置曲隐藏不得破坏磁盘源文件'
    );

    // 一键恢复预置曲目
    const restoreRes = await fetch(`${baseUrl}/api/scores/restore-presets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(restoreRes.status, 200);
    const restoreJson = await restoreRes.json();
    assert.equal(restoreJson.ok, true);
    assert.deepEqual(restoreJson.restoredIds, ['five-centimeters-quartet']);
    assert.equal(restoreJson.hiddenPresetsCount, 0);
    assert.ok(restoreJson.scores.some((s) => s.id === 'five-centimeters-quartet'));
  });

  it('3. 上传 .musicxml / .mxl (ZIP) / .mid 自动转换、拆分独立分谱与删除', async () => {
    const quartetXml = fs.readFileSync(
      path.join(PROJECT_ROOT, 'public', 'scores', 'five-centimeters-quartet', 'full_score.musicxml'),
      'utf8'
    );

    // 3a. 上传中文文件名 .musicxml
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
    assert.equal(upXmlJson.score.subtitleCn, '秒速五厘米', '导出/上传含 source-cn 的 MusicXML 应保留歌曲出处');
    assert.equal(upXmlJson.score.subtitleEn, '5 Centimeters per Second');
    assert.ok(upXmlJson.score.midiUrl);

    // 3b. 上传压缩 .mxl 文件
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

    // 3c. 上传多轨 .mid（钢琴 + 小提琴）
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

  it('4. OpenAI 兼容 Chat Completions 流式扒谱、SSE 推送、自动降级与多轮 Steer', async () => {
    // 模拟首次请求网关不支持 reasoning_effort 返回 400，验证客户端自动降级重试成功
    mockAi.setRejectReasoningOnce(true);

    const createRes = await fetch(`${baseUrl}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '樱花小品',
        prompt: '请编写一段 A 大调钢琴与小提琴二重奏',
        instruments: ['piano', 'violin']
      })
    });
    assert.equal(createRes.status, 202);
    const created = await createRes.json();
    assert.ok(created.jobId);

    const events = await collectSseUntilTerminal(`${baseUrl}${created.streamUrl}`);
    const eventNames = events.map((e) => e.event);
    assert.ok(eventNames.includes('reasoning'), 'SSE 应推送 reasoning 推理流');
    assert.ok(eventNames.includes('delta'), 'SSE 应推送 delta 文本流');
    assert.ok(eventNames.includes('done'), 'SSE 应推送 done 事件');

    const doneEvent = events.find((e) => e.event === 'done');
    assert.equal(doneEvent.data.meta.parts.length, 2);

    // 验证成品已自动归档至曲库，且各独立分谱可拉取
    const scoreRes = await fetch(`${baseUrl}/api/scores/${encodeURIComponent(doneEvent.data.scoreId)}`);
    assert.equal(scoreRes.status, 200);
    const archivedScore = await scoreRes.json();
    assert.equal(archivedScore.parts.length, 2);
    assert.equal(archivedScore.subtitleCn, '', '单曲/占位来源词应自动置空');
    assert.equal(archivedScore.subtitleEn, '', 'None/未知来源词应自动置空');
    assert.equal(archivedScore.composer, 'Test Composer', '真实作曲家应保留');
    assert.equal(archivedScore.arranger, '', 'AI 模型/工具名不应作为改编者显示');

    // 测试完成后多轮 steer：要求追加大提琴分谱
    const steerRes = await fetch(`${baseUrl}/api/transcribe/${encodeURIComponent(created.jobId)}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '请额外拆分并加入大提琴分谱' })
    });
    assert.equal(steerRes.status, 200);

    // 等待第 2 轮完成
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const j = await (await fetch(`${baseUrl}/api/transcribe/${encodeURIComponent(created.jobId)}`)).json();
      if (j.turn === 2 && j.status === 'completed') {
        assert.equal(j.resultMeta.parts.length, 3, 'Steer 修订后应新增第 3 个大提琴独立分谱');
        break;
      }
      if (i === 39) assert.fail('Steer 第 2 轮未在预期时间内完成');
    }
  });

  it('5. OpenAI Responses API 协议支持与运行中 Interrupt 立即中止', async () => {
    // 5a. Responses API 模式（同时校验默认留空/auto 时小节数与目标乐器完全交由模型自主选择）
    const beforeRespCount = mockAi.capturedRequests.length;
    const respCreate = await fetch(`${baseUrl}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Responses 测试曲',
        prompt: '输出钢琴与小提琴二重奏',
        measuresHint: 'auto',
        instruments: '自动',
        apiMode: 'responses'
      })
    });
    assert.equal(respCreate.status, 202);
    const respCreated = await respCreate.json();
    const { streamUrl } = respCreated;
    assert.equal(respCreated.measuresHint, null, 'measuresHint 为 auto/留空时不得回退硬编码 24');
    assert.deepEqual(respCreated.instruments, ['auto'], 'instruments 为自动/留空时应归一化为 auto');
    const events = await collectSseUntilTerminal(`${baseUrl}${streamUrl}`);
    const done = events.find((e) => e.event === 'done');
    assert.ok(done, 'Responses API 模式应正常完成并推送 done');
    assert.equal(done.data.meta.title, 'Responses API Etude');
    const respReq = mockAi.capturedRequests.slice(beforeRespCount).find((r) => r.url === '/v1/responses');
    assert.ok(respReq, '应发出 /v1/responses 请求');
    const respInputStr = JSON.stringify(respReq.body);
    assert.ok(respInputStr.includes('由模型根据曲目结构'), '未指定小节建议时应告知模型自主决定小节数');
    assert.ok(respInputStr.includes('由模型根据曲目风格'), '未指定乐器时应告知模型自主选择乐器');

    // 5b. 运行中 Interrupt 立即中止慢流
    mockAi.setSlowMode(true);
    try {
      const slowCreate = await fetch(`${baseUrl}/api/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '中断测试',
          prompt: '生成长曲目',
          apiMode: 'chat_completions'
        })
      });
      const slowJob = await slowCreate.json();
      await new Promise((r) => setTimeout(r, 250));

      const intRes = await fetch(`${baseUrl}/api/transcribe/${encodeURIComponent(slowJob.jobId)}/interrupt`, {
        method: 'POST'
      });
      assert.equal(intRes.status, 200);
      const intJson = await intRes.json();
      assert.equal(intJson.status, 'interrupted');
      assert.equal(intJson.interrupted, true);
    } finally {
      mockAi.setSlowMode(false);
    }
  });

  it('6. 真实 WAV 音频上传 -> FFmpeg + Python DSP 声学分析（含 OpenAI 与 dsp_only 双模式）', async () => {
    const wavBuf = buildTestWavAMajor(4, 22050);

    // 6a. dsp_only 离线模式直接产出可播放乐谱
    const mpDsp = buildMultipartBody(
      { title: '本地声学测试', mode: 'dsp_only' },
      [{ fieldName: 'file', filename: 'a_major_test.wav', contentType: 'audio/wav', buffer: wavBuf }]
    );
    const dspRes = await fetch(`${baseUrl}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': mpDsp.contentType },
      body: mpDsp.body
    });
    assert.equal(dspRes.status, 202);
    const dspJob = await dspRes.json();
    const dspEvents = await collectSseUntilTerminal(`${baseUrl}${dspJob.streamUrl}`, 25_000);
    const dspDone = dspEvents.find((e) => e.event === 'done');
    assert.ok(dspDone, '本地 WAV DSP 分析与离线制谱应成功完成');
    assert.ok(dspDone.data.meta.totalMeasures >= 1);

    // 6b. OpenAI 模式验证声学分析 JSON 被准确注入到模型请求 prompt 中
    const beforeCount = mockAi.capturedRequests.length;
    const mpAi = buildMultipartBody(
      { title: '音频AI扒谱测试', instruments: 'piano,violin', prompt: '还原前奏并配小提琴' },
      [{ fieldName: 'file', filename: 'a_major_ai.wav', contentType: 'audio/wav', buffer: wavBuf }]
    );
    const aiRes = await fetch(`${baseUrl}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': mpAi.contentType },
      body: mpAi.body
    });
    assert.equal(aiRes.status, 202);
    const aiJob = await aiRes.json();
    const aiEvents = await collectSseUntilTerminal(`${baseUrl}${aiJob.streamUrl}`, 25_000);
    assert.ok(aiEvents.some((e) => e.event === 'done'));

    const latestReq = mockAi.capturedRequests.slice(beforeCount).find((r) => r.url === '/v1/chat/completions');
    assert.ok(latestReq, '应发出 /v1/chat/completions 请求');
    const userMsg = latestReq.body.messages.find((m) => m.role === 'user');
    assert.ok(
      String(userMsg.content).includes('已解码并提取的上传音频真实内容报告') && String(userMsg.content).includes('BPM'),
      '发给模型的 prompt 应包含本地声学分析报告'
    );
  });

  it('7. 开源 SoundFont 目录、Range 校验与自包含前端 AudioWorklet 依赖校验', async () => {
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

  it('8. 272K 上下文协作对话、手动/命令/自动上下文压缩与共识带入扒谱', async () => {
    // 8a. 验证默认上下文配置为 272K (272000) 且默认开启自动压缩
    const cfgRes = await fetch(`${baseUrl}/api/ai/config`);
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.contextWindowTokens, 272_000, '默认上下文窗口应为 272K (272000)');
    assert.equal(cfg.autoCompact, true, '默认应启用自动上下文压缩');

    // 8b. 创建对话会话并验证 272K 上下文统计
    const createRes = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scoreContext: { title: '樱花测试曲', keySignature: 'A major', totalMeasures: 32 }
      })
    });
    assert.equal(createRes.status, 201);
    const { session } = await createRes.json();
    assert.equal(session.contextStats.limitTokens, 272_000);
    const sid = session.sessionId;

    // 辅助读取 POST SSE 对话流
    const postChatSse = async (content) => {
      const res = await fetch(`${baseUrl}/api/ai/chat/${encodeURIComponent(sid)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ content })
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      const events = [];
      let curEv = 'message';
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('event:')) curEv = line.slice(6).trim();
        else if (line.startsWith('data:')) {
          const raw = line.slice(5).trim();
          let data = raw;
          try { data = JSON.parse(raw); } catch {}
          events.push({ event: curEv, data });
        }
      }
      return events;
    };

    // 8c. 多轮对话协商音乐细节（包含较长上下文用于验证压缩降载）
    const ev1 = await postChatSse(`我想把前奏改成温柔的 A 大调钢琴加小提琴和大提琴，速度 64 BPM。${'补充织体和踏板细节讨论。'.repeat(60)}`);
    assert.ok(ev1.some((e) => e.event === 'reasoning'), '对话应流式推送思考过程');
    assert.ok(ev1.some((e) => e.event === 'delta'), '对话应流式推送模型正文');
    assert.ok(ev1.some((e) => e.event === 'done'), '对话应正常结束并回传 contextStats');

    const ev2 = await postChatSse(`高潮段希望加入大提琴长线条低音，并在尾声保留渐慢。${'更多段落过渡讨论内容。'.repeat(60)}`);
    const done2 = ev2.find((e) => e.event === 'done');
    assert.ok(done2.data.contextStats.activeMessages === 4);

    // 8d. 手动上下文压缩（折叠旧消息为结构化摘要并显著降低活跃上下文）
    const beforeCompact = (await (await fetch(`${baseUrl}/api/ai/chat/${encodeURIComponent(sid)}`)).json()).session;
    const compactRes = await fetch(`${baseUrl}/api/ai/chat/${encodeURIComponent(sid)}/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instructions: '保留大提琴与 A 大调要求' })
    });
    assert.equal(compactRes.status, 200);
    const compactJson = await compactRes.json();
    assert.equal(compactJson.compacted, true);
    assert.equal(compactJson.foldedCount, 2, '4 条活跃消息默认折叠前 2 条并保留最近 2 条');
    assert.ok(compactJson.summary.includes('大提琴'), '压缩摘要应保留关键乐器共识');
    assert.ok(compactJson.afterTokens < beforeCompact.contextStats.estimatedTokens, '压缩后活跃 token 估算应下降');

    // 8e. 支持对话框内直接输入 /compact 命令
    const evCmd = await postChatSse('/compact 保留全部核心编配方案');
    assert.ok(evCmd.some((e) => e.event === 'compact_done' && e.data.compacted === true), '/compact 命令应直接完成压缩');

    // 8f. 将 chatSessionId 带入 POST /api/transcribe，验证沟通共识自动注入给扒谱模型（并触发大提琴第 3 声部）
    const beforeTx = mockAi.capturedRequests.length;
    const txRes = await fetch(`${baseUrl}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatSessionId: sid,
        mode: 'openai'
      })
    });
    assert.equal(txRes.status, 202);
    const txJob = await txRes.json();
    const txEvents = await collectSseUntilTerminal(`${baseUrl}${txJob.streamUrl}`);
    const txDone = txEvents.find((e) => e.event === 'done');
    assert.ok(txDone, '仅凭对话共识启动扒谱也应成功完成');
    assert.equal(txDone.data.meta.parts.length, 3, '扒谱模型应继承对话框中商定的大提琴分谱共识');
    const txReq = mockAi.capturedRequests.slice(beforeTx).find((r) => r.url === '/v1/chat/completions');
    assert.ok(
      String(txReq.body.messages.find((m) => m.role === 'user')?.content || '').includes('前期与用户在对话框中商定的细节共识'),
      '扒谱请求应自动携带对话共识块'
    );

    // 8g. 验证超过阈值自动触发上下文压缩（创建小窗口 8192 会话模拟接近上限）
    const smallSessRes = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contextWindowTokens: 8192, autoCompact: true })
    });
    const smallSid = (await smallSessRes.json()).session.sessionId;
    const sendSmall = async (c) => {
      const r = await fetch(`${baseUrl}/api/ai/chat/${encodeURIComponent(smallSid)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: c })
      });
      return r.text();
    };
    await sendSmall('第一轮长需求说明：' + '段落细节编配讨论'.repeat(420));
    const autoText = await sendSmall('第二轮超阈值消息：' + '继续细化高潮段声部对位'.repeat(420));
    assert.ok(autoText.includes('event: compact_done'), '达到阈值时应自动触发上下文压缩并推送 compact_done');
  });

  it('9. 对话中上传音频实时解析、声学内容注入模型上下文与扒谱任务无缝复用', async () => {
    const createRes = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(createRes.status, 201);
    const sid = (await createRes.json()).session.sessionId;

    // 9a. 上传真实 WAV 音频到当前对话会话并立即执行 FFmpeg + DSP 声学解析
    const wavBuf = buildTestWavAMajor(4);
    const mpWav = buildMultipartBody(
      {},
      [{ fieldName: 'file', filename: 'a-major-dialog-test.wav', contentType: 'audio/wav', buffer: wavBuf }]
    );
    const attRes = await fetch(`${baseUrl}/api/ai/chat/${encodeURIComponent(sid)}/attachment`, {
      method: 'POST',
      headers: { 'Content-Type': mpWav.contentType },
      body: mpWav.body
    });
    assert.equal(attRes.status, 200);
    const attJson = await attRes.json();
    assert.equal(attJson.ok, true);
    assert.equal(attJson.attachedAudio.filename, 'a-major-dialog-test.wav');
    assert.equal(attJson.attachedAudio.kind, 'audio');
    assert.ok(attJson.attachedAudio.durationSeconds >= 3.5);
    assert.ok(attJson.attachedAudio.estimatedBpm > 0);
    assert.ok(attJson.attachedAudio.totalMeasures >= 1);
    assert.ok(attJson.notice && attJson.notice.kind === 'audio_attachment');

    // 9b. 在对话框发消息，验证发送给模型的上下文已注入完整声学内容报告（而非仅文件名）
    const beforeChatReq = mockAi.capturedRequests.length;
    const chatRes = await fetch(`${baseUrl}/api/ai/chat/${encodeURIComponent(sid)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ content: '帮我分析刚才上传音频的调性、速度和和弦走向' })
    });
    assert.equal(chatRes.status, 200);
    await chatRes.text();
    const sentReq = mockAi.capturedRequests.slice(beforeChatReq).find((r) => r.url === '/v1/chat/completions');
    assert.ok(sentReq, '应向模型发起对话请求');
    const sysPrompt = String(sentReq.body.messages.find((m) => m.role === 'system')?.content || '');
    assert.ok(sysPrompt.includes('已解码并提取的上传音频真实内容报告'), '对话系统上下文应注入已解析的真实声学报告');
    assert.ok(sysPrompt.includes('a-major-dialog-test.wav') && sysPrompt.includes('BPM'), '声学报告应包含文件名与速度 BPM');
    assert.ok(sysPrompt.includes('逐小节声学/音符轮廓') && sysPrompt.includes('LH:'), '声学报告应包含逐小节和弦与高低音轮廓');

    // 9c. 不重复上传文件，仅传 chatSessionId 启动 dsp_only 扒谱，验证无缝复用对话附件与分析缓存
    const txRes = await fetch(`${baseUrl}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatSessionId: sid, mode: 'dsp_only' })
    });
    assert.equal(txRes.status, 202);
    const txJob = await txRes.json();
    assert.equal(txJob.inputFileName, 'a-major-dialog-test.wav');
    const txEvs = await collectSseUntilTerminal(`${baseUrl}${txJob.streamUrl}`);
    assert.ok(txEvs.some((e) => e.event === 'done'), '仅传 chatSessionId 应复用已解析音频并成功出谱');

    // 9d. 删除对话附件后，上下文应移除该音频报告
    const delAttRes = await fetch(`${baseUrl}/api/ai/chat/${encodeURIComponent(sid)}/attachment`, {
      method: 'DELETE'
    });
    assert.equal(delAttRes.status, 200);
    const afterSess = (await (await fetch(`${baseUrl}/api/ai/chat/${encodeURIComponent(sid)}`)).json()).session;
    assert.equal(afterSess.attachedAudio, null);
  });
});
