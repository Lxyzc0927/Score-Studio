import { DEMO_ID, getSoundFonts, loadScoreBundle } from "./api.js";
import { ScoreView } from "./score-view.js";
import { Keyboard } from "./keyboard.js";
import { AudioEngine } from "./audio.js";
import { Transport } from "./transport.js";
import { setupUI, fitStage } from "./ui.js";

async function boot() {
  fitStage();
  window.addEventListener("resize", fitStage);

  try {
    await document.fonts.ready;
  } catch {
    /* older engines */
  }

  const audio = new AudioEngine();
  const keyboard = new Keyboard(document.getElementById("keys"), {
    onKeyDown: (midi, hand) => audio.liveNoteOn(midi, hand, 0.78),
    onKeyUp: (midi) => audio.liveNoteOff(midi),
  });

  const view = new ScoreView({
    sheet: document.getElementById("scoreSheet"),
    host: document.getElementById("osmd"),
    tint: document.getElementById("measureTint"),
    cursor: document.getElementById("cursor"),
    numberEl: document.getElementById("systemNumber"),
  });

  const initial = new URLSearchParams(location.search);
  let currentBundle = await loadScoreBundle(initial.get("score") || DEMO_ID, initial.get("part"));
  if (typeof BroadcastChannel === "function") {
    const channel = new BroadcastChannel("astra.ensemble");
    channel.onmessage = () => audio.ensemble.releaseToOtherTab();
    audio.ensemble.onClaim = () => channel.postMessage("active");
  }
  audio.configureParts(currentBundle.meta.parts || [], currentBundle.meta.id);
  if (currentBundle.activePartId) audio.ensembleTarget = currentBundle.activePartId;
  window.addEventListener("pagehide", () => audio.ensemble.leave());

  if (currentBundle.empty) {
    view.clear();
  } else {
    await view.load(
      currentBundle.systems,
      (done, total) => {
        if (done === total) console.info(`[Astra] engraved ${total} systems`);
      },
      { isMultiPart: currentBundle.isMultiPartView }
    );
  }

  const transport = new Transport({
    timing: currentBundle.timing,
    viewedPartId: currentBundle.activePartId,
    audio,
    view,
    keyboard,
    onFrame: () => {},
  });
  audio.ensemble.onDisplaced = () => transport.pause();

  let ui = null;
  let loadVersion = 0;
  function syncUrl() {
    const url = new URL(location.href);
    url.searchParams.set("score", currentBundle.meta.id);
    if (currentBundle.activePartSlug) url.searchParams.set("part", currentBundle.activePartSlug);
    else url.searchParams.delete("part");
    url.searchParams.delete("bar");
    history.replaceState(null, "", url);
  }

  async function loadScore(scoreId, partSlug = null) {
    const version = ++loadVersion;
    ui?.cancelScoreDrag();
    const prevScoreId = currentBundle?.meta?.id || null;
    const position = transport.t;
    transport.pause();
    keyboard.clearAll();
    const bundle = await loadScoreBundle(scoreId, partSlug);
    if (version !== loadVersion) return;
    // 读取乐谱期间旧谱面仍可见，替换之前释放新发生的指针捕获。
    ui?.cancelScoreDrag();
    currentBundle = bundle;

    const sameScore = prevScoreId === bundle.meta.id;
    if (!sameScore) audio.configureParts(bundle.meta.parts || [], bundle.meta.id);
    audio.ensembleTarget = bundle.activePartId || bundle.meta.parts?.[0]?.id || null;
    if (bundle.empty) {
      view.clear();
    } else {
      await view.load(bundle.systems, null, { isMultiPart: bundle.isMultiPartView });
    }
    if (version !== loadVersion) return;
    transport.loadTiming(bundle.timing, bundle.activePartId);
    if (sameScore) transport.seek(position);
    syncUrl();

    // 切换至带有 FL 工程原配音库的曲目（如 Moonlight）时，自动匹配其 FL 工程音库与 15 声部音色
    const prefSf = bundle.meta?.preferredSoundFont || null;
    if (prefSf && prevScoreId !== scoreId && audio.soundFontUrl !== prefSf) {
      audio.useSoundFont(prefSf).catch(() => {});
      if (ui && typeof ui.refreshSoundFontPresets === "function") {
        await ui.refreshSoundFontPresets(prefSf);
      }
      const sel = document.getElementById("soundfontSelect");
      if (sel) sel.value = prefSf;
    }

    if (ui) {
      if (version !== loadVersion) return;
      ui.setScoreState(bundle.meta, bundle.activePartSlug || null);
      if (!sameScore && bundle.meta.parts?.length > 1 && !audio.soundFontUrl) {
        const banks = await getSoundFonts();
        if (version !== loadVersion) return;
        audio.soundFontUrl = (banks?.defaultSoundFont || banks?.installed?.[0])?.url || null;
        await ui.refreshSoundFontPresets(audio.soundFontUrl || "");
        if (version !== loadVersion) return;
      }
      if (typeof ui.syncStageInstrumentToPart === "function") {
        ui.syncStageInstrumentToPart(bundle.activePartSlug || null);
      }
    }
    window.Astra.meta = bundle.meta;
    window.Astra.timing = bundle.timing;
    transport.emit(true);
    return bundle;
  }

  ui = setupUI({
    transport,
    audio,
    meta: currentBundle.meta,
    activePartSlug: currentBundle.activePartSlug,
    view,
    onLoadScore: loadScore,
  });

  transport.onFrame = (snap) => {
    view.update(snap);
    keyboard.setStates(snap.keys);
    ui.updateChrome(snap);
  };
  const firstBar = Number(initial.get("bar"));
  if (Number.isInteger(firstBar) && firstBar > 0) transport.seekMeasure(firstBar);
  transport.emit(true);

  // 后台登记默认 SoundFont / VST3 音库（优先 FL 工程原配音库 -> 已保存有效音库 -> FL Studio 2026 Packs -> FluidR3）
  getSoundFonts().then((sfData) => {
    const installed = sfData?.installed || [];
    const vstBanks = sfData?.vstBanks || [];
    const prefSf = currentBundle?.meta?.preferredSoundFont || null;
    const defSf = sfData?.defaultSoundFont || installed[0];
    const savedValid =
      audio.soundFontUrl &&
      (installed.some((s) => s.url === audio.soundFontUrl) ||
        vstBanks.some((b) => b.url === audio.soundFontUrl));

    if (prefSf && installed.some((s) => s.url === prefSf)) {
      audio.soundFontUrl = prefSf;
    } else if (!savedValid) {
      if (defSf?.url) {
        audio.soundFontUrl = defSf.url;
      }
    }
    if (ui && typeof ui.refreshSoundFontPresets === "function") {
      ui.refreshSoundFontPresets(audio.soundFontUrl || "", { restoreVst: true }).then(() => {
        ui.syncStageInstrumentToPart(currentBundle.activePartSlug || null);
      });
    }
  });
  // 若用户此前开启了 FL Studio 实时 MIDI 桥接，启动时自动静默重连 loopMIDI
  if (audio.midiEnabled) {
    audio.initMidiAccess().catch(() => {});
  }

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.06, (now - last) / 1000);
    last = now;
    transport.tick(dt);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---------- verification / integration hooks ----------
  window.Astra = {
    meta: currentBundle.meta,
    timing: currentBundle.timing,
    transport,
    view,
    audio,
    keyboard,
    ui,
    loadScore,
    ready: true,
    play: () => transport.play(),
    pause: () => transport.pause(),
    seek: (t) => {
      transport.seek(t);
      transport.pause();
    },
    seekMeasure: (m, f = 0) => {
      transport.seekMeasure(m, f);
      transport.pause();
    },
    fonts() {
      const faces = [];
      for (const f of document.fonts) {
        faces.push({ family: f.family, weight: f.weight, style: f.style, status: f.status });
      }
      const wanted = ["Playfair Display", "Noto Serif SC", "Noto Sans SC", "DM Mono", "Noto Sans", "Noto Serif"];
      return wanted.map((family) => ({
        family,
        loaded: document.fonts.check(`16px "${family}"`),
        faces: faces.filter((f) => f.family.replace(/["']/g, "") === family),
      }));
    },
    state(n) {
      transport.pause();
      if (n === 1) transport.seek(-0.001);
      else if (n === 2) transport.seekMeasure(2, 0.62);
      else if (n === 3) transport.seekMeasure(63, 0.3);
      else if (n === 4) transport.seek(331.2);
      return transport.current;
    },
    inspect() {
      return {
        scoreId: currentBundle.meta.id,
        systems: view.systems.length,
        measures: view.measureGeo.size,
        notes: transport.notes.length,
        paintedNoteheads: view.painted.length,
        audioMode: audio.mode,
        soundFontUrl: audio.soundFontUrl,
        current: transport.current,
        fonts: this.fonts(),
      };
    },
  };

  console.info("[Astra] ready", {
    systems: view.systems.length,
    measures: view.measureGeo.size,
    notes: transport.notes.length,
    total: currentBundle.timing.total,
  });
}

boot().catch((err) => {
  console.error("[Astra] boot failed", err);
  const box = document.createElement("pre");
  box.style.cssText =
    "position:fixed;left:24px;bottom:24px;z-index:99;max-width:60ch;padding:12px 14px;border-radius:10px;background:rgba(252,247,244,.95);border:1px solid #d9b4bd;font:12px/1.5 monospace;color:#8c2f45;box-shadow:0 10px 30px rgba(92,58,66,.15)";
  box.textContent = "Astra 启动失败：\n" + (err && err.stack ? err.stack : String(err));
  document.body.appendChild(box);
});
