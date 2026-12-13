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

  let currentBundle = await loadScoreBundle(DEMO_ID, null);
  audio.configureParts(currentBundle.meta.parts || []);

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
    audio,
    view,
    keyboard,
    onFrame: () => {},
  });

  let ui = null;

  async function loadScore(scoreId, partSlug = null) {
    transport.pause();
    keyboard.clearAll();
    const bundle = await loadScoreBundle(scoreId, partSlug);
    currentBundle = bundle;

    audio.configureParts(bundle.meta.parts || []);
    if (bundle.empty) {
      view.clear();
    } else {
      await view.load(bundle.systems, null, { isMultiPart: bundle.isMultiPartView });
    }
    transport.loadTiming(bundle.timing);
    transport.setViewedPartId(bundle.activePartId || null);

    if (ui) ui.setScoreState(bundle.meta, bundle.activePartSlug || null);
    window.Astra.meta = bundle.meta;
    window.Astra.timing = bundle.timing;
    transport.emit(true);
    return bundle;
  }

  ui = setupUI({
    transport,
    audio,
    meta: currentBundle.meta,
    view,
    onLoadScore: loadScore,
  });

  transport.onFrame = (snap) => {
    view.update(snap);
    keyboard.setStates(snap.keys);
    ui.updateChrome(snap);
  };
  transport.emit(true);

  // 后台登记默认开源 SoundFont（FluidR3Mono_GM.sf3），在首次点击播放/弹键时自动激活 SpessaSynth 采样
  getSoundFonts().then((sfData) => {
    const defSf = sfData?.defaultSoundFont || sfData?.installed?.[0];
    if (defSf?.url && !audio.soundFontUrl) {
      audio.soundFontUrl = defSf.url;
    }
  });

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
    steerPrompt: (text) => {
      ui.openDrawer("ai");
      const box = document.getElementById("aiChatInput");
      if (box) {
        box.value = text;
        box.focus();
      }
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
