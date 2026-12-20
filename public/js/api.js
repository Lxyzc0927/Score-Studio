/**
 * Astra Score Studio — 乐谱、曲库、音色库与本机音源接口
 */

import { buildTimingFromMusicXml, sliceMusicXmlIntoSystems } from "./musicxml-client.js";

export const DEMO_ID = "five-centimeters-piano";
export const webEdition = globalThis.document?.documentElement?.dataset.edition === "web";

// 公网站点仅在部署时启用云端演奏，始终不连接本地工作站的管理接口。
let webCatalog;
let cloudCatalog;
async function readCloudBanks() {
  if (!webEdition || document.documentElement.dataset.stage !== "1") return [];
  cloudCatalog ??= fetch("/api/stage/catalog", { signal:AbortSignal.timeout(6000) })
    .then(res => res.ok ? res.json() : null).catch(() => null);
  const data = await cloudCatalog;
  if (!data?.banks?.length) cloudCatalog = null;
  return data?.banks || [];
}
function readWebCatalog() {
  return webCatalog ??= getJson("/catalog.json");
}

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
  const data = webEdition ? await readWebCatalog() : await getJson("/api/scores", null);
  if (data && Array.isArray(data.scores)) {
    return {
      scores: data.scores,
      fromBackend: !webEdition,
    };
  }
  return {
    scores: [FALLBACK_META],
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

  // 独奏曲可随曲库包提供原谱分行和演奏时间轴。缺少任一行时回退到完整谱面。
  const usePrebuilt = (meta.id === DEMO_ID && (!partSlug || partSlug === "piano")) ||
    (meta.prebuiltSystems === true && meta.timingUrl && meta.parts?.length === 1 && (!partSlug || activePart));
  if (usePrebuilt) {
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
      if (systems.length > 0 && systems.length === manifest.systems.length) {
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

  // 通用路径适用于预置合奏曲目以及用户导入的乐谱。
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

export async function getInstruments() {
  const data = webEdition ? await readWebCatalog() : await getJson("/api/instruments", null);
  return data && Array.isArray(data.instruments) ? data.instruments : [];
}

export async function getSoundFonts() {
  if (webEdition) {
    const [catalog,cloudBanks] = await Promise.all([readWebCatalog(),readCloudBanks()]);
    return { ...catalog?.soundfonts, cloudBanks };
  }
  return getJson("/api/soundfonts", null);
}

export async function getSoundFontPresets(fileOrUrl = "") {
  let file = String(fileOrUrl || "").trim();
  if (file.startsWith("cloud:")) {
    const bank = (await readCloudBanks()).find(b => b.url === file);
    return bank ? { soundfont:bank, presets:bank.presets } : null;
  }
  if (file.startsWith("/soundfonts/")) {
    try {
      file = decodeURIComponent(file.slice("/soundfonts/".length));
    } catch {
      file = file.slice("/soundfonts/".length);
    }
  }
  if (webEdition) {
    const catalog = await readWebCatalog();
    return file ? catalog?.presets?.[file] : catalog?.synth;
  }
  const qs = file ? `?file=${encodeURIComponent(file)}` : "";
  return getJson(`/api/soundfonts/presets${qs}`, null);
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

export async function getFlStudioStatus() {
  if (webEdition) return null;
  return getJson("/api/fl-studio/status", null);
}

export async function syncFlStudioSoundFont() {
  const res = await fetch("/api/fl-studio/sync-soundfont", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `FL Studio 音库同步失败 (${res.status})`);
  return data;
}

export async function launchFlStudio() {
  const res = await fetch("/api/fl-studio/launch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `启动 FL Studio 失败 (${res.status})`);
  return data;
}

export async function openScoreInFlStudio(scoreId) {
  const res = await fetch("/api/fl-studio/open-score", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scoreId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `打开 FL Studio 失败 (${res.status})`);
  return data;
}

// ---------- 本地无头 VST3 / Kontakt 8 直出宿主（免开 FL Studio） ----------
export async function getVstStatus() {
  if (webEdition) return null;
  return getJson("/api/vst/status", null);
}

export async function selectVstPreset({ bankId, presetId = "" } = {}) {
  const res = await fetch("/api/vst/select", {
    method: "POST",
    // 包含宿主启动、Kontakt 载入和音量同步的时间。
    signal: AbortSignal.timeout(150_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bankId, presetId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `加载本地 VST3 音色失败 (${res.status})`);
  return data;
}

export async function sendVstMidi(events, collapseChannel = true, presetId) {
  if (!Array.isArray(events) || !events.length) return false;
  try {
    const res = await fetch("/api/vst/midi", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events, collapseChannel, presetId }),
      keepalive: true,
    });
    return res.ok && (await res.json()).ok === true;
  } catch {
    return false;
  }
}

export function vstAllNotesOff() {
  if (webEdition) return;
  fetch("/api/vst/all-notes-off", { method: "POST" }).catch(() => {});
}

export function setVstVolume(gain) {
  fetch("/api/vst/volume", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ gain }),
  }).catch(() => {});
}

export async function openVstEditor({ pluginId = "kontakt8", presetName = "" } = {}) {
  const res = await fetch("/api/vst/open-editor", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pluginId, presetName }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `打开 VST3 插件窗口失败 (${res.status})`);
  return data;
}

export async function testVstNote({ midi = 60, vel = 108, chord = true } = {}) {
  const res = await fetch("/api/vst/test-note", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ midi, vel, chord }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `VST3 试音失败 (${res.status})`);
  return data;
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
