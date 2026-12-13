/**
 * Astra Score Studio — 前端全量 REST & SSE 客户端
 * 对接本地 Node.js 后端（曲库/独立分谱、上传转换、开源音库下载、OpenAI 兼容 API 配置/测试/扒谱流）
 */

import { buildTimingFromMusicXml, sliceMusicXmlIntoSystems } from "./musicxml-client.js";

export const DEMO_ID = "five-centimeters-piano";

const FALLBACK_META = {
  id: DEMO_ID,
  title: "One more time, One more chance",
  subtitleCn: "秒速五厘米",
  subtitleEn: "5 Centimeters per Second",
  composer: "Masayoshi Yamazaki",
  arranger: "Animenz",
  keySignature: "A major",
  timeSignature: "4/4",
  measureCount: 82,
  totalMeasures: 82,
  durationSeconds: 335,
  fullScoreUrl: `/scores/${DEMO_ID}/score.musicxml`,
  fullScorePath: "score.musicxml",
  isPreset: true,
  parts: [{ id: "P1", slug: "piano", name: "钢琴", gmProgram: 0, channel: 0, scorePath: "parts/piano.musicxml" }],
};

export async function getJson(url, fallback = null) {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return fallback;
    return await res.json();
  } catch {
    return fallback;
  }
}

export async function getText(url, fallback = "") {
  try {
    const res = await fetch(url);
    if (!res.ok) return fallback;
    return await res.text();
  } catch {
    return fallback;
  }
}

const EMPTY_META = {
  id: "__empty__",
  isEmpty: true,
  title: "暂无曲目",
  subtitleCn: "",
  subtitleEn: "",
  composer: "",
  arranger: "",
  keySignature: "—",
  timeSignature: "—",
  measureCount: 0,
  totalMeasures: 0,
  durationSeconds: 0,
  isPreset: false,
  sections: [],
  parts: [],
};

export function buildEmptyBundle() {
  return {
    empty: true,
    meta: { ...EMPTY_META },
    xml: "",
    timing: {
      total: 0,
      measureStarts: [0],
      measureDurations: [1],
      measureBeats: [4],
      notes: [],
      sections: [],
      pedalSpans: [],
    },
    systems: [],
    activePartSlug: null,
    activePartId: null,
    isMultiPartView: false,
  };
}

export async function getScoreLibrary() {
  const data = await getJson("/api/scores", null);
  if (data && Array.isArray(data.scores)) {
    return {
      scores: data.scores,
      hiddenPresetsCount: Number(data.hiddenPresetsCount || 0),
      hiddenPresets: Array.isArray(data.hiddenPresets) ? data.hiddenPresets : [],
      fromBackend: true,
    };
  }
  return {
    scores: [FALLBACK_META],
    hiddenPresetsCount: 0,
    hiddenPresets: [],
    fromBackend: false,
  };
}

export async function listScores() {
  const lib = await getScoreLibrary();
  return lib.scores;
}

export async function deleteScore(scoreId) {
  const res = await fetch(`/api/scores/${encodeURIComponent(scoreId)}`, {
    method: "DELETE",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `删除曲目失败 (${res.status})`);
  return data;
}

export async function restorePresetScores(id = null) {
  const res = await fetch("/api/scores/restore-presets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(id ? { id } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `恢复预置曲目失败 (${res.status})`);
  return data;
}

/**
 * 加载任意曲目的总谱或指定单乐器独立分解谱（自动兼容预构建 systems/timing 与通用 MusicXML 切片）
 */
export async function loadScoreBundle(scoreId = DEMO_ID, partSlug = null) {
  const lib = await getScoreLibrary();
  const scores = lib.scores;
  if (lib.fromBackend && scores.length === 0) {
    return buildEmptyBundle();
  }
  let meta =
    (scoreId ? scores.find((s) => s.id === scoreId) : null) ||
    scores.find((s) => s.id === DEMO_ID) ||
    scores[0] ||
    FALLBACK_META;

  const base = meta.fullScoreUrl
    ? meta.fullScoreUrl.replace(/\/[^/]+$/, "")
    : `/scores/${meta.id}`;

  const fullXmlUrl = meta.fullScoreUrl || `/scores/${meta.id}/score.musicxml`;
  const activePart = partSlug ? (meta.parts || []).find((p) => p.slug === partSlug) : null;
  const viewXmlUrl = activePart && activePart.scoreUrl ? activePart.scoreUrl : fullXmlUrl;

  // 若加载的是默认 82 小节钢琴示范曲且查看总谱/钢琴，直接复用预构建的 24 行出版级系统与精确时间轴
  const usePrebuiltDemo = meta.id === DEMO_ID && (!partSlug || partSlug === "piano");
  if (usePrebuiltDemo) {
    const [xml, timing, manifest] = await Promise.all([
      getText(fullXmlUrl, ""),
      getJson(`${base}/timing.json`, null),
      getJson(`${base}/systems/manifest.json`, null),
    ]);
    if (xml && timing && manifest && Array.isArray(manifest.systems)) {
      const docs = await Promise.all(manifest.systems.map((s) => getText(`${base}/systems/${s.file}`, "")));
      const systems = manifest.systems
        .map((s, i) => ({ start: s.start, end: s.end, xml: docs[i] }))
        .filter((s) => s.xml);
      if (systems.length > 0) {
        return {
          meta,
          xml,
          timing,
          systems,
          activePartSlug: partSlug,
          isMultiPartView: false,
        };
      }
    }
  }

  // 通用路径：适用于室内乐四重奏（总谱或独立单乐器分谱）、上传乐谱及 AI 扒谱成品
  const [fullXml, viewXml] = await Promise.all([
    getText(fullXmlUrl, ""),
    viewXmlUrl === fullXmlUrl ? Promise.resolve(null) : getText(viewXmlUrl, ""),
  ]);

  const effectiveFullXml = fullXml || viewXml;
  const effectiveViewXml = viewXml || fullXml;
  if (!effectiveViewXml) throw new Error(`无法载入曲目 ${meta.title || scoreId} 的 MusicXML`);

  // 音频时间轴始终基于完整总谱构建，这样切换单乐器谱时仍可选择「看单谱 + 听全合奏」或「独奏该乐器」！
  const timing = buildTimingFromMusicXml(effectiveFullXml, meta);
  const systems = sliceMusicXmlIntoSystems(effectiveViewXml);
  const isMultiPartView = !activePart && (meta.parts || []).length > 1;

  return {
    meta,
    xml: effectiveViewXml,
    timing,
    systems,
    activePartSlug: activePart ? activePart.slug : null,
    activePartId: activePart ? activePart.id : null,
    isMultiPartView,
  };
}

export async function loadDemoBundle() {
  return loadScoreBundle(DEMO_ID, null);
}

export async function getHealth(probe = false) {
  return getJson(`/api/health?probe=${probe ? 1 : 0}`, null);
}

export async function getAiConfig() {
  return getJson("/api/ai/config", null);
}

export async function updateAiConfig(patch) {
  const res = await fetch("/api/ai/config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `保存配置失败 (${res.status})`);
  return data;
}

export async function testAiConnection(overrides = {}) {
  const res = await fetch("/api/ai/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(overrides),
  });
  return res.json().catch(() => ({ ok: false, error: "无法连接本地后端" }));
}

export async function listAiModels() {
  return getJson("/api/ai/models", null);
}

export async function getInstruments() {
  const data = await getJson("/api/instruments", null);
  return data && Array.isArray(data.instruments) ? data.instruments : [];
}

export async function getSoundFonts() {
  return getJson("/api/soundfonts", null);
}

export async function downloadSoundFont(id) {
  const res = await fetch("/api/soundfonts/download", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, async: false }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `音库下载失败 (${res.status})`);
  return data;
}

export async function startTranscribe(payload) {
  const isFormData = payload instanceof FormData;
  const res = await fetch("/api/transcribe", {
    method: "POST",
    headers: isFormData ? undefined : { "Content-Type": "application/json" },
    body: isFormData ? payload : JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `扒谱任务创建失败 (${res.status})`);
  return data;
}

export async function steerTranscribe(jobId, prompt) {
  const res = await fetch(`/api/transcribe/${encodeURIComponent(jobId)}/steer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `纠偏请求失败 (${res.status})`);
  return data;
}

export async function interruptTranscribe(jobId) {
  const res = await fetch(`/api/transcribe/${encodeURIComponent(jobId)}/interrupt`, {
    method: "POST",
  });
  return res.json().catch(() => ({}));
}

export async function uploadScoreFile(file, meta = {}) {
  const fd = new FormData();
  fd.append("file", file);
  for (const [k, v] of Object.entries(meta)) if (v) fd.append(k, v);
  const res = await fetch("/api/scores/upload", { method: "POST", body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `上传失败 (${res.status})`);
  return data;
}

export function subscribeTranscribe(jobId, onEvent) {
  const es = new EventSource(`/api/transcribe/${encodeURIComponent(jobId)}/stream`);
  const types = ["status", "log", "delta", "reasoning", "artifact", "done", "error", "snapshot"];
  for (const type of types) {
    es.addEventListener(type, (ev) => {
      try {
        onEvent({ type, data: JSON.parse(ev.data) });
      } catch {
        /* ignore malformed frame */
      }
    });
  }
  es.onerror = () => onEvent({ type: "transport-error", data: {} });
  return () => es.close();
}

// ---------- AI 协作对话（272K 上下文 + 流式 SSE + 上下文压缩） ----------
export async function listChatSessions() {
  const data = await getJson("/api/ai/chat", null);
  return data && Array.isArray(data.sessions) ? data.sessions : [];
}

export async function createChatSession(options = {}) {
  const res = await fetch("/api/ai/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `创建对话会话失败 (${res.status})`);
  return data.session;
}

export async function getChatSession(sessionId) {
  const data = await getJson(`/api/ai/chat/${encodeURIComponent(sessionId)}`, null);
  return data && data.session ? data.session : null;
}

export async function deleteChatSession(sessionId) {
  const res = await fetch(`/api/ai/chat/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  return res.json().catch(() => ({ ok: false }));
}

export async function compactChatSession(sessionId, options = {}) {
  const res = await fetch(`/api/ai/chat/${encodeURIComponent(sessionId)}/compact`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `压缩上下文失败 (${res.status})`);
  return data;
}

export async function stopChatSession(sessionId) {
  const res = await fetch(`/api/ai/chat/${encodeURIComponent(sessionId)}/stop`, { method: "POST" });
  return res.json().catch(() => ({ ok: false }));
}

export async function uploadChatAttachment(sessionId, file) {
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch(`/api/ai/chat/${encodeURIComponent(sessionId)}/attachment`, {
    method: "POST",
    body: fd,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `音频解析失败 (${res.status})`);
  return data;
}

export async function removeChatAttachment(sessionId) {
  const res = await fetch(`/api/ai/chat/${encodeURIComponent(sessionId)}/attachment`, {
    method: "DELETE",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `移除附件失败 (${res.status})`);
  return data;
}

export async function streamChatMessage(sessionId, payload, onEvent, signal = null) {
  const res = await fetch(`/api/ai/chat/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(payload),
    signal: signal || undefined,
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `发送对话失败 (${res.status})`);
  }
  if (!res.body) throw new Error("对话响应流为空");

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let curEvent = "message";
  let dataLines = [];

  const flush = () => {
    if (!dataLines.length) {
      curEvent = "message";
      return;
    }
    const raw = dataLines.join("\n");
    let parsed = raw;
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* keep raw string */
    }
    const evType = curEvent;
    curEvent = "message";
    dataLines = [];
    onEvent?.({ type: evType, data: parsed });
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line === "") {
        flush();
        continue;
      }
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) curEvent = line.slice(6).trim();
      else if (line.startsWith("data:")) {
        const piece = line.slice(5);
        dataLines.push(piece.startsWith(" ") ? piece.slice(1) : piece);
      }
    }
  }
  buf += decoder.decode();
  if (buf.trim()) {
    for (const line of buf.split(/\r?\n/)) {
      if (line.startsWith("event:")) curEvent = line.slice(6).trim();
      else if (line.startsWith("data:")) {
        const piece = line.slice(5);
        dataLines.push(piece.startsWith(" ") ? piece.slice(1) : piece);
      }
    }
  }
  flush();
}
