import {
  compactChatSession,
  createChatSession,
  downloadSoundFont,
  getAiConfig,
  getChatSession,
  getHealth,
  getInstruments,
  getSoundFonts,
  interruptTranscribe,
  listAiModels,
  listScores,
  startTranscribe,
  steerTranscribe,
  stopChatSession,
  streamChatMessage,
  subscribeTranscribe,
  testAiConnection,
  updateAiConfig,
  uploadScoreFile,
} from "./api.js";
import { GM_INSTRUMENT_GROUPS } from "./gm-instruments.js";

function sanitizeOriginSubtitle(value) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  if (
    /^(?:无|暂无|未知|不详|单曲|独立单曲|原创|原创单曲|纯音乐|器乐曲|钢琴曲|未标注)$/i.test(s) ||
    /^(?:none|n\/a|na|null|undefined|unknown|single|original|original\s+single|standalone|untitled|-+|—+)$/i.test(s) ||
    /^(?:imported\s+midi|local\s+dsp(?:\s+baseline)?(?:\s+transcription)?|本地声学初稿|ai\s*扒谱|ai\s*编配|ai\s*transcription)$/i.test(s)
  ) {
    return "";
  }
  return s;
}

function sanitizeCreditName(value) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  if (
    /^(?:无|暂无|未知|不详|佚名|未标注|无改编|原曲|无编曲)$/i.test(s) ||
    /^(?:none|n\/a|na|null|undefined|unknown|unknown\s+composer|unknown\s+arranger|anonymous|-+|—+)$/i.test(s) ||
    /^(?:astra\s+local\s+dsp|astra\s+score\s+studio|local\s+dsp|ai\s*扒谱|ai\s*编配)$/i.test(s) ||
    /\/\s*astra\s+score\s+studio$/i.test(s)
  ) {
    return "";
  }
  return s;
}

export function fitStage() {
  const stage = document.getElementById("stage");
  if (!stage) return;
  const scale = Math.min(window.innerWidth / 1280, window.innerHeight / 720);
  stage.style.transform = `scale(${scale})`;
  stage.style.left = `${(window.innerWidth - 1280 * scale) / 2}px`;
  stage.style.top = `${(window.innerHeight - 720 * scale) / 2}px`;
}

function fmtTime(seconds) {
  const s = Math.max(0, Math.floor(seconds + 1e-6));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function fmtKeySignature(ks) {
  if (!ks) return "A major";
  if (typeof ks === "string") return ks;
  const sharpMaj = ["C", "G", "D", "A", "E", "B", "F#", "C#"];
  const flatMaj = ["C", "F", "Bb", "Eb", "Ab", "Db", "Gb", "Cb"];
  const f = Number(ks.fifths ?? 0);
  const name = f >= 0 ? sharpMaj[Math.min(7, f)] : flatMaj[Math.min(7, -f)];
  return `${name} ${ks.mode || "major"}`;
}

function fmtTimeSignature(ts) {
  if (!ts) return "4/4";
  if (typeof ts === "string") return ts;
  return `${ts.beats || 4}/${ts.beatType || 4}`;
}

const ICON_PLAY = '<path d="M4.5 3.2 12.5 8l-8 4.8z"/>';
const ICON_PAUSE = '<path d="M4.6 3h2.5v10H4.6zM9 3h2.5v10H9z"/>';
const ICON_VOL_ON = '<path d="M7.5 2.6 4.2 5.4H2v5.2h2.2l3.3 2.8z"/><path d="M10.4 5.8a3 3 0 0 1 0 4.4M12.3 3.9a5.6 5.6 0 0 1 0 8.2"/>';
const ICON_VOL_LOW = '<path d="M7.5 2.6 4.2 5.4H2v5.2h2.2l3.3 2.8z"/><path d="M10.4 5.8a3 3 0 0 1 0 4.4"/>';
const ICON_VOL_OFF = '<path d="M7.5 2.6 4.2 5.4H2v5.2h2.2l3.3 2.8z"/><path d="M10.5 6 14 10M14 6l-3.5 4"/>';

export function setupUI({ transport, audio, meta, onLoadScore }) {
  const $ = (id) => document.getElementById(id);

  let currentMeta = meta;
  let currentPartSlug = null;
  let gmCatalog = [];
  let tickEls = [];

  const statusEl = $("status");
  const iconPlay = $("iconPlay");
  const ambientVol = $("ambientVol");
  const btnMute = $("btnMute");
  const iconMute = $("iconMute");
  const volumeSlider = $("volumeSlider");
  const volumePct = $("volumePct");

  // ---------- 动态刷新顶部元信息、进度条段落刻度与分谱混音 UI ----------
  function renderScoreHeaderAndTicks(scoreMeta, activePartSlug = null) {
    currentMeta = scoreMeta;
    currentPartSlug = activePartSlug;

    const totalBars = scoreMeta.totalMeasures || scoreMeta.measureCount || transport.starts.length;
    const cn = sanitizeOriginSubtitle(scoreMeta.subtitleCn);
    const en = sanitizeOriginSubtitle(scoreMeta.subtitleEn);

    $("scoreTitle").textContent = scoreMeta.title || "Untitled Score";
    const subRow = $("subtitleRow");
    if (subRow) subRow.style.display = cn || en ? "" : "none";
    $("scoreSubtitleCn").textContent = cn;
    $("scoreSubtitleCn").style.display = cn ? "" : "none";
    $("scoreSubtitleEn").textContent = en;
    $("scoreSubtitleEn").style.display = en ? "" : "none";
    const subRule = $("subtitleRule");
    if (subRule) subRule.style.display = cn && en ? "" : "none";

    const composer = sanitizeCreditName(scoreMeta.composer);
    const arranger = sanitizeCreditName(scoreMeta.arranger);
    const hasComposer = Boolean(composer);
    const hasArranger = Boolean(arranger);
    const creditRows = (hasComposer ? 1 : 0) + (hasArranger ? 1 : 0);

    const creditsBlock = $("creditsBlock");
    if (creditsBlock) {
      creditsBlock.style.display = creditRows > 0 ? "" : "none";
      creditsBlock.classList.toggle("is-single-credit", creditRows === 1);
    }

    $("creditComposer").textContent = composer;
    $("creditComposer").style.display = hasComposer ? "" : "none";
    const compLabel = $("creditComposerLabel");
    if (compLabel) compLabel.style.display = hasComposer ? "" : "none";

    $("creditArranger").textContent = arranger;
    $("creditArranger").style.display = hasArranger ? "" : "none";
    const arrLabel = $("creditArrangerLabel");
    if (arrLabel) {
      arrLabel.style.display = hasArranger ? "" : "none";
      if (hasArranger) {
        arrLabel.textContent =
          scoreMeta.arrangerLabel || (scoreMeta.id === "five-centimeters-piano" ? "钢琴改编" : "编曲");
      }
    }

    const creditRule = $("creditRule");
    if (creditRule) creditRule.style.display = creditRows > 0 ? "" : "none";
    $("measureTotal").textContent = String(totalBars);
    $("timeTotal").textContent = fmtTime(transport.total);

    $("mixKey").textContent = fmtKeySignature(scoreMeta.keySignature);
    $("mixTime").textContent = fmtTimeSignature(scoreMeta.timeSignature);
    $("mixBars").textContent = `${totalBars} 小节`;

    // 重建进度条段落刻度线（支持悬停提示段落名、点击跳转段落）
    const tickWrap = $("ticks");
    tickWrap.innerHTML = "";
    tickEls = [];
    const sections = scoreMeta.sections || transport.sections || [];
    for (const s of sections) {
      const startMeasure = s.startMeasure ?? s.start ?? 1;
      const t = transport.starts[startMeasure - 1];
      if (t == null) continue;
      const el = document.createElement("div");
      el.className = "tick";
      el.style.left = `${(t / transport.total) * 100}%`;
      el.title = `${s.label || s.name || ""} (第 ${startMeasure} 小节)`;
      el.addEventListener("pointerdown", (ev) => {
        ev.stopPropagation();
        transport.seek(t);
        reveal();
      });
      tickWrap.appendChild(el);
      tickEls.push({ el, t });
    }

    renderPartViewPills();
    renderMixerRows();
  }

  function renderPartViewPills() {
    const wrap = $("partViewPills");
    const soloWrap = $("soloViewWrap");
    const soloToggle = $("soloViewToggle");
    if (!wrap) return;

    wrap.innerHTML = "";
    const parts = currentMeta.parts || [];

    const makePill = (label, slug) => {
      const btn = document.createElement("button");
      btn.className = "pill" + (currentPartSlug === slug ? " is-active" : "");
      btn.textContent = label;
      btn.addEventListener("click", async () => {
        if (currentPartSlug === slug) return;
        await onLoadScore(currentMeta.id, slug);
      });
      return btn;
    };

    wrap.appendChild(makePill(parts.length > 1 ? "总谱 (全部乐器)" : "完整大谱表", null));
    if (parts.length > 1) {
      for (const p of parts) {
        wrap.appendChild(makePill(p.name || p.slug, p.slug));
      }
    }

    const viewingSingleOfMulti = parts.length > 1 && Boolean(currentPartSlug);
    soloWrap.style.display = viewingSingleOfMulti ? "flex" : "none";
    if (!viewingSingleOfMulti) {
      soloToggle.checked = false;
      audio.setSoloViewedPart(null);
    }
  }

  $("soloViewToggle").addEventListener("change", (e) => {
    const activePart = (currentMeta.parts || []).find((p) => p.slug === currentPartSlug);
    audio.setSoloViewedPart(e.target.checked && activePart ? activePart.id : null);
  });

  function renderMixerRows() {
    const list = $("mixerList");
    if (!list) return;
    list.innerHTML = "";

    const parts = currentMeta.parts || [];
    // 单乐器钢琴：展示右手 / 左手独立混音、静音与独奏
    if (parts.length <= 1) {
      const hands = [
        { hand: 1, name: "右手 · Right Hand", sub: "Treble Staff · Staff 1", color: "#b93b5d" },
        { hand: 2, name: "左手 · Left Hand", sub: "Bass Staff · Staff 2", color: "#0a7883" },
      ];
      for (const item of hands) {
        const row = document.createElement("div");
        row.className = "part-row";
        row.innerHTML = `
          <span class="part-dot" style="background:${item.color}"></span>
          <div class="part-info">
            <span class="part-name">${item.name}</span>
            <span class="part-sub">${item.sub}</span>
          </div>
          <div class="part-controls">
            <button class="mini-btn ${audio.handMuted[item.hand] ? "is-mute" : ""}" data-hmute="${item.hand}" title="静音">M</button>
            <button class="mini-btn ${audio.handSolo[item.hand] ? "is-solo" : ""}" data-hsolo="${item.hand}" title="独奏">S</button>
          </div>
          <input class="part-vol" type="range" min="0" max="100" value="${Math.round((audio.volume[item.hand] ?? 0.82) * 100)}" data-hvol="${item.hand}">
        `;
        list.appendChild(row);
      }

      list.querySelectorAll("[data-hmute]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const h = Number(btn.dataset.hmute);
          audio.setHandMuted(h, !audio.handMuted[h]);
          syncHandStatusClasses();
          renderMixerRows();
        });
      });
      list.querySelectorAll("[data-hsolo]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const h = Number(btn.dataset.hsolo);
          audio.setHandSolo(h, !audio.handSolo[h]);
          syncHandStatusClasses();
          renderMixerRows();
        });
      });
      list.querySelectorAll("[data-hvol]").forEach((inp) => {
        inp.addEventListener("input", () => {
          audio.setVolume(Number(inp.dataset.hvol), Number(inp.value) / 100);
        });
      });
      return;
    }

    // 多乐器合奏：为每个声部提供 M / S / 音量 / GM 音色下拉替换
    for (const p of parts) {
      const state = audio.parts.get(p.id) || {
        id: p.id,
        channel: p.channel ?? 0,
        program: p.gmProgram ?? 0,
        volume: 0.85,
        muted: false,
        solo: false,
        isPercussion: Boolean(p.isPercussion),
      };

      const row = document.createElement("div");
      row.className = "part-row part-row--wrap";

      const gmOpts = state.isPercussion
        ? '<option value="0">GM Ch10 标准爵士鼓组</option>'
        : (gmCatalog.length
            ? gmCatalog.filter((g) => !g.isPercussion)
            : [
                { program: 0, name: "音乐会三角钢琴" },
                { program: 40, name: "小提琴" },
                { program: 42, name: "大提琴" },
                { program: 73, name: "长笛" },
              ]
          )
            .map(
              (g) =>
                `<option value="${g.program}" ${g.program === state.program ? "selected" : ""}>GM ${g.program} · ${g.name}</option>`
            )
            .join("");

      row.innerHTML = `
        <span class="part-dot" style="background:${p.color || "#b93b5d"}"></span>
        <div class="part-info">
          <span class="part-name">${p.name || p.slug}</span>
          <span class="part-sub">Ch ${state.channel + 1}${state.isPercussion ? " · Percussion" : ` · GM ${state.program}`}</span>
        </div>
        <div class="part-controls">
          <button class="mini-btn ${state.muted ? "is-mute" : ""}" data-pmute="${p.id}" title="静音">M</button>
          <button class="mini-btn ${state.solo ? "is-solo" : ""}" data-psolo="${p.id}" title="独奏">S</button>
        </div>
        <input class="part-vol" type="range" min="0" max="100" value="${Math.round(state.volume * 100)}" data-pvol="${p.id}">
        <select class="part-gm" data-pgm="${p.id}" ${state.isPercussion ? "disabled" : ""}>${gmOpts}</select>
      `;
      list.appendChild(row);
    }

    list.querySelectorAll("[data-pmute]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.pmute;
        const cur = audio.parts.get(id);
        if (cur) audio.setPartState(id, { muted: !cur.muted });
        renderMixerRows();
      });
    });
    list.querySelectorAll("[data-psolo]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.psolo;
        const cur = audio.parts.get(id);
        if (cur) audio.setPartState(id, { solo: !cur.solo });
        renderMixerRows();
      });
    });
    list.querySelectorAll("[data-pvol]").forEach((inp) => {
      inp.addEventListener("input", () => {
        audio.setPartState(inp.dataset.pvol, { volume: Number(inp.value) / 100 });
      });
    });
    list.querySelectorAll("[data-pgm]").forEach((sel) => {
      sel.addEventListener("change", () => {
        audio.setPartState(sel.dataset.pgm, { program: Number(sel.value) });
        renderMixerRows();
      });
    });
  }

  function syncHandStatusClasses() {
    statusEl.classList.toggle("is-rh-muted", !audio.isAudible({ hand: 1 }));
    statusEl.classList.toggle("is-lh-muted", !audio.isAudible({ hand: 2 }));
  }

  // 点击 Layer 3 左手 / 右手图例块快速切换静音
  statusEl.querySelectorAll("[data-toggle-hand]").forEach((el) => {
    el.addEventListener("click", () => {
      const hand = Number(el.dataset.toggleHand);
      audio.setHandMuted(hand, !audio.handMuted[hand]);
      syncHandStatusClasses();
      renderMixerRows();
    });
  });

  // ---------- Layer 3 · 延音踏板后的乐器音色选择器（支持音色库全分类乐器实时弹奏） ----------
  const stageInstSelect = $("stageInstrument");
  function populateStageInstruments(extraItems = []) {
    if (!stageInstSelect) return;
    const prevVal = stageInstSelect.value || "gm:0";
    stageInstSelect.innerHTML = "";
    const seen = new Set();

    for (const grp of GM_INSTRUMENT_GROUPS) {
      const og = document.createElement("optgroup");
      og.label = grp.group;
      for (const item of grp.items) {
        const val = item.isPercussion ? `perc:${item.program}` : `gm:${item.program}`;
        seen.add(val);
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = item.name;
        og.appendChild(opt);
      }
      stageInstSelect.appendChild(og);
    }

    // 若后端 /api/instruments 返回了扩展自定义乐器条目，自动追加到下拉库
    const extras = (extraItems || []).filter((item) => {
      const val = item.isPercussion ? `perc:${item.program ?? 0}` : `gm:${item.program ?? 0}`;
      return !seen.has(val);
    });
    if (extras.length > 0) {
      const og = document.createElement("optgroup");
      og.label = "扩展音色库";
      for (const item of extras) {
        const val = item.isPercussion ? `perc:${item.program ?? 0}` : `gm:${item.program ?? 0}`;
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = item.name || `GM ${item.program}`;
        og.appendChild(opt);
      }
      stageInstSelect.appendChild(og);
    }

    stageInstSelect.value = prevVal;
    if (!stageInstSelect.value) stageInstSelect.value = "gm:0";
    syncStageInstrumentLabel();
  }

  function syncStageInstrumentLabel() {
    const lbl = $("stageInstrumentLabel");
    if (!lbl || !stageInstSelect) return;
    const opt = stageInstSelect.options[stageInstSelect.selectedIndex];
    lbl.textContent = opt ? opt.textContent : "音乐会三角钢琴";
  }

  if (stageInstSelect) {
    populateStageInstruments();
    const prewarmSf = () => audio.resume();
    stageInstSelect.addEventListener("pointerdown", prewarmSf);
    stageInstSelect.addEventListener("focus", prewarmSf);
    stageInstSelect.addEventListener("change", () => {
      const val = stageInstSelect.value || "gm:0";
      const isPercussion = val.startsWith("perc:");
      const program = Number(val.split(":")[1] || 0);
      syncStageInstrumentLabel();
      audio.setKeyboardInstrument({ program, isPercussion });
      stageInstSelect.blur();
    });
  }

  // 暂停状态下点击「延音踏板」图标或文字，可手动踩下/松开实时键盘延音踏板
  let manualLivePedal = false;
  const pedalTargets = statusEl.querySelectorAll(".pedal, .status__label--pedal");
  pedalTargets.forEach((el) => {
    el.style.cursor = "pointer";
    el.title = "暂停时点击可手动切换实时演奏延音踏板";
    el.addEventListener("click", () => {
      if (transport.playing) return;
      manualLivePedal = !manualLivePedal;
      audio.setLivePedal(manualLivePedal);
      statusEl.classList.toggle("is-pedal", manualLivePedal);
    });
  });

  // ---------- 播放状态栏与进度条实时刷新 ----------
  function setPlayIcon(playing) {
    const mode = playing ? "pause" : "play";
    if (iconPlay.dataset.mode !== mode) {
      iconPlay.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
      iconPlay.dataset.mode = mode;
    }
  }

  function setMuteIcon(level) {
    const mode = level === "off" || level === true ? "off" : level === "low" ? "low" : "on";
    if (iconMute.dataset.mode !== mode) {
      iconMute.innerHTML = mode === "off" ? ICON_VOL_OFF : mode === "low" ? ICON_VOL_LOW : ICON_VOL_ON;
      iconMute.dataset.mode = mode;
    }
  }

  function syncVolumeUI() {
    const isOff = audio.muted || audio.masterVolume <= 0.001;
    const pct = isOff ? 0 : Math.round(audio.masterVolume * 100);
    if (volumeSlider) {
      volumeSlider.value = String(pct);
      volumeSlider.style.setProperty("--vol-pct", `${pct}%`);
    }
    if (volumePct) volumePct.textContent = `${pct}%`;
    if (ambientVol) ambientVol.classList.toggle("is-muted", isOff);
    btnMute.classList.toggle("is-active", isOff);
    setMuteIcon(isOff ? "off" : pct < 50 ? "low" : "on");
  }

  let volumeDragging = false;
  if (volumeSlider) {
    volumeSlider.addEventListener("pointerdown", () => {
      volumeDragging = true;
      reveal(4000);
    });
    window.addEventListener("pointerup", () => {
      if (volumeDragging) {
        volumeDragging = false;
        reveal(2500);
      }
    });
    volumeSlider.addEventListener("input", () => {
      const wasMuted = audio.muted;
      const pct = Number(volumeSlider.value);
      audio.setMasterVolume(pct / 100);
      if (wasMuted && !audio.muted) transport.syncScheduleHead();
      syncVolumeUI();
      reveal(3000);
    });
  }
  if (ambientVol) {
    ambientVol.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const wasMuted = audio.muted;
        const curPct = audio.muted ? 0 : Math.round(audio.masterVolume * 100);
        const nextPct = Math.max(0, Math.min(100, curPct + (e.deltaY < 0 ? 5 : -5)));
        audio.setMasterVolume(nextPct / 100);
        if (wasMuted && !audio.muted) transport.syncScheduleHead();
        syncVolumeUI();
        reveal(2500);
      },
      { passive: false }
    );
  }
  syncVolumeUI();

  function updateChrome(snap) {
    if (snap.playing) manualLivePedal = false;
    statusEl.classList.toggle("is-pedal", snap.playing ? Boolean(snap.pedal) : Boolean(snap.pedal || manualLivePedal));
    $("sectionName").textContent = snap.section || "前奏";
    $("measureNow").textContent = String(snap.measureNo).padStart(2, "0");
    $("timeNow").textContent = fmtTime(snap.t);
    $("trackFill").style.width = `${(snap.progress * 100).toFixed(3)}%`;
    $("knob").style.left = `${(snap.progress * 100).toFixed(3)}%`;
    $("rateLabel").textContent = `${snap.rate.toFixed(2)}×`;
    setPlayIcon(snap.playing);
    syncVolumeUI();
    document.querySelector('[data-act="loop"]').classList.toggle("is-active", snap.loop);
    for (const tick of tickEls) tick.el.classList.toggle("is-passed", snap.t >= tick.t);
  }

  // ---------- 沉浸式悬浮控件自动显隐 ----------
  const ambient = $("ambient");
  let hideTimer = null;
  function reveal(ms = 2500) {
    ambient.classList.add("is-shown");
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!volumeDragging && !document.querySelector(".drawer.is-open")) ambient.classList.remove("is-shown");
    }, ms);
  }
  window.addEventListener("pointermove", (e) => {
    const edge = 150;
    if (
      e.clientY > window.innerHeight - edge ||
      e.clientX < edge ||
      e.clientX > window.innerWidth - edge ||
      e.clientY < 90
    ) {
      reveal();
    }
  });

  function act(name) {
    switch (name) {
      case "play":
        transport.toggle();
        break;
      case "prev":
        transport.stepMeasure(-1);
        break;
      case "next":
        transport.stepMeasure(1);
        break;
      case "slower":
        transport.nudgeRate(-0.05);
        break;
      case "faster":
        transport.nudgeRate(0.05);
        break;
      case "loop":
        transport.toggleLoop();
        break;
      case "mute": {
        const wasMuted = audio.muted;
        audio.setMuted(!audio.muted);
        if (wasMuted && !audio.muted) transport.syncScheduleHead();
        syncVolumeUI();
        transport.emit(true);
        break;
      }
      case "mix":
        openDrawer("mix");
        break;
      case "transcribe":
        openDrawer("ai");
        break;
      default:
        break;
    }
    reveal();
  }

  ambient.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    act(btn.dataset.act);
  });

  // ---------- 键盘快捷键 ----------
  window.addEventListener("keydown", (e) => {
    const tag = ((e.target && e.target.tagName) || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    switch (e.code) {
      case "Space":
        e.preventDefault();
        transport.toggle();
        reveal();
        break;
      case "ArrowLeft":
        e.preventDefault();
        transport.stepMeasure(-1);
        reveal();
        break;
      case "ArrowRight":
        e.preventDefault();
        transport.stepMeasure(1);
        reveal();
        break;
      case "BracketLeft":
        transport.nudgeRate(-0.05);
        reveal();
        break;
      case "BracketRight":
        transport.nudgeRate(0.05);
        reveal();
        break;
      case "KeyL":
        transport.toggleLoop();
        reveal();
        break;
      case "KeyM":
        toggleDrawer("mix");
        break;
      case "KeyT":
        toggleDrawer("ai");
        break;
      case "Escape":
        closeDrawers();
        break;
      default:
        break;
    }
  });

  // ---------- 进度条拖拽 Scrub ----------
  const track = $("track");
  let scrubbing = false;
  const timeFromEvent = (e) => {
    const r = track.getBoundingClientRect();
    const p = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    return p * transport.total;
  };
  track.addEventListener("pointerdown", (e) => {
    scrubbing = true;
    track.setPointerCapture(e.pointerId);
    transport.seek(timeFromEvent(e));
    reveal();
  });
  window.addEventListener("pointermove", (e) => {
    if (scrubbing) transport.seek(timeFromEvent(e));
  });
  window.addEventListener("pointerup", () => {
    scrubbing = false;
  });

  // ---------- 抽屉管理 ----------
  const scrim = $("scrim");
  const drawers = { mix: $("drawerMix"), ai: $("drawerAi") };
  let openName = null;

  function openDrawer(name) {
    for (const [key, el] of Object.entries(drawers)) {
      el.classList.toggle("is-open", key === name);
      el.setAttribute("aria-hidden", key === name ? "false" : "true");
    }
    scrim.classList.add("is-open");
    ambient.classList.remove("is-shown");
    openName = name;
    if (name === "mix") hydrateMix();
    if (name === "ai") hydrateAiDrawer();
  }

  function closeDrawers() {
    for (const el of Object.values(drawers)) {
      el.classList.remove("is-open");
      el.setAttribute("aria-hidden", "true");
    }
    scrim.classList.remove("is-open");
    openName = null;
    reveal();
  }

  function toggleDrawer(name) {
    if (openName === name) closeDrawers();
    else openDrawer(name);
  }

  scrim.addEventListener("click", closeDrawers);
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", closeDrawers);
  });

  // ---------- 分谱、音库与曲库抽屉 ----------
  async function hydrateMix() {
    const [sfData, scores, instruments] = await Promise.all([
      getSoundFonts(),
      listScores(),
      gmCatalog.length ? Promise.resolve(gmCatalog) : getInstruments(),
    ]);
    if (instruments.length) {
      gmCatalog = instruments;
      populateStageInstruments(gmCatalog);
    }
    renderMixerRows();
    renderSoundFontPanel(sfData);
    renderScoreList(scores);
  }

  function renderSoundFontPanel(data) {
    const sel = $("soundfontSelect");
    const hint = $("soundfontHint");
    const catWrap = $("soundfontCatalog");
    const installed = (data && data.installed) || [];
    const catalog = (data && data.catalog) || [];

    sel.innerHTML = '<option value="">内置 WebAudio 合成器</option>';
    for (const sf of installed) {
      const opt = document.createElement("option");
      opt.value = sf.url || "";
      opt.textContent = `${sf.name} · ${sf.sizeLabel || ""}`.trim();
      sel.appendChild(opt);
    }

    const activeUrl = audio.soundFontUrl || (installed.find((s) => s.isDefault) || installed[0])?.url || "";
    sel.value = activeUrl;

    if (audio.mode === "soundfont") {
      hint.textContent = `SpessaSynth AudioWorklet 已就绪（实时采样 + 真实 CC64 延音踏板）。`;
    } else if (installed.length) {
      hint.textContent = `已发现 ${installed.length} 个本机音色库，点击播放或切换选项即自动启用 SpessaSynth 采样发声。`;
    } else {
      hint.textContent = "尚未安装开源 SF2/SF3 音库，可在下方一键下载，当前使用内置合成器兜底发声。";
    }

    // 渲染可一键下载的开源目录（过滤未安装的项）
    catWrap.innerHTML = "";
    for (const item of catalog) {
      if (item.installed) continue;
      const row = document.createElement("div");
      row.className = "sf-item";
      row.innerHTML = `
        <div>
          <div>${item.name}</div>
          <div class="sf-item__sub">${item.sizeLabel} · ${item.license}</div>
        </div>
        <button class="btn btn--sm" data-dl-sf="${item.id}">下载</button>
      `;
      catWrap.appendChild(row);
    }

    catWrap.querySelectorAll("[data-dl-sf]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.dlSf;
        btn.disabled = true;
        btn.textContent = "下载中…";
        hint.textContent = `正在从开源镜像下载 ${id} 到本机 soundfonts/…`;
        try {
          const res = await downloadSoundFont(id);
          const fresh = await getSoundFonts();
          if (res.item?.url) {
            await audio.useSoundFont(res.item.url);
          }
          renderSoundFontPanel(fresh);
        } catch (err) {
          hint.textContent = `下载失败：${err.message}`;
          btn.disabled = false;
          btn.textContent = "重试";
        }
      });
    });
  }

  $("soundfontSelect").addEventListener("change", async (e) => {
    const url = e.target.value || null;
    const hint = $("soundfontHint");
    if (!url) {
      await audio.useSoundFont(null);
      hint.textContent = "已切换为内置 WebAudio 合成器。";
      return;
    }
    hint.textContent = "正在加载 SoundFont 到 SpessaSynth AudioWorklet…";
    const ok = await audio.useSoundFont(url);
    hint.textContent = ok
      ? "SpessaSynth 采样引擎已热切换就绪（支持多乐器 GM 音色与真实踏板）。"
      : "音色库将在首次播放交互后自动激活（当前由内置合成器兜底）。";
  });

  function renderScoreList(scores) {
    const list = $("scoreList");
    if (!list) return;
    list.innerHTML = "";
    for (const sc of scores) {
      const btn = document.createElement("button");
      btn.className = "score-row" + (sc.id === currentMeta.id ? " is-active" : "");
      const partsDesc = (sc.parts || []).length > 1 ? `${sc.parts.length} 乐器分谱` : "钢琴独奏";
      const bars = sc.totalMeasures || sc.measureCount || "—";
      const origin = sanitizeOriginSubtitle(sc.subtitleCn) || sanitizeOriginSubtitle(sc.subtitleEn);
      const subParts = [origin, `${bars} 小节`, partsDesc].filter(Boolean);
      btn.innerHTML = `
        <div class="score-row__art"></div>
        <div class="score-row__meta">
          <p class="score-row__title">${sc.title || sc.id}</p>
          <p class="score-row__sub">${subParts.join(" · ")}</p>
        </div>
      `;
      btn.addEventListener("click", async () => {
        if (sc.id === currentMeta.id && !currentPartSlug) return;
        btn.disabled = true;
        try {
          await onLoadScore(sc.id, null);
          renderScoreList(scores);
        } finally {
          btn.disabled = false;
        }
      });
      list.appendChild(btn);
    }
  }

  // 上传本地 .musicxml / .mxl / .mid
  const fileInput = $("scoreFileInput");
  $("btnUploadScore").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    await handleUploadFile(file);
  });

  async function handleUploadFile(file) {
    const hint = $("uploadHint");
    hint.textContent = `正在解析并导入「${file.name}」…`;
    try {
      const res = await uploadScoreFile(file);
      const score = res.score;
      hint.textContent = `已导入「${score.title}」（${score.totalMeasures} 小节，${score.parts.length} 声部）`;
      await onLoadScore(score.id, null);
      const scores = await listScores();
      renderScoreList(scores);
    } catch (err) {
      hint.textContent = `导入失败：${err.message}`;
    }
  }

  // 舞台全域拖拽导入乐谱
  const dropOverlay = $("dropOverlay");
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    dragDepth++;
    dropOverlay.classList.add("is-active");
  });
  window.addEventListener("dragover", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.classList.remove("is-active");
  });
  window.addEventListener("drop", async (e) => {
    dragDepth = 0;
    dropOverlay.classList.remove("is-active");
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    e.preventDefault();
    if (/\.(musicxml|xml|mxl|mid|midi)$/i.test(file.name)) {
      openDrawer("mix");
      await handleUploadFile(file);
    } else if (/\.(mp3|wav|flac|m4a|ogg|mp4|webm)$/i.test(file.name)) {
      openDrawer("ai");
      const dt = new DataTransfer();
      dt.items.add(file);
      $("aiAudioFile").files = dt.files;
      updateAiParamsSummary();
      appendNoticeCard(`已附加音频「${file.name}」：可以先在对话框中确认编配细节，或直接点击「开始扒谱」。`);
    }
  });

  // ---------- OpenAI 兼容 AI 协作对话框（272K 上下文 + 上下文压缩）与扒谱流水线 ----------
  const dot = $("providerDot");
  const provName = $("providerName");
  const provSub = $("providerSub");
  const startBtn = $("aiStart");
  const stopBtn = $("aiStop");
  const loadResultBtn = $("aiLoadResult");
  const steerBtn = $("aiSteerBtn");

  const chatList = $("aiChatList");
  const chatInput = $("aiChatInput");
  const chatSendBtn = $("aiChatSend");
  const chatCtxBadge = $("chatCtxBadge");
  const chatCtxFill = $("chatCtxFill");
  const chatComposerHint = $("chatComposerHint");
  const btnCompactCtx = $("btnCompactCtx");
  const btnNewChat = $("btnNewChat");

  let activeJobId = null;
  let lastFinishedJobId = null;
  let lastScoreId = null;
  let closeStream = null;
  let activeJobCard = null;
  let deltaChars = 0;

  let chatSessionId = null;
  let chatSession = null;
  let chatStreaming = false;
  let chatCompacting = false;
  let chatAbortCtrl = null;
  let defaultContextWindow = 272000;

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderSafeMarkdown(rawText) {
    const text = String(rawText ?? "");
    if (!text) return "";
    // 先切分围栏代码块，避免内部被行内规则改写
    const segments = [];
    const fenceRe = /```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g;
    let lastIdx = 0;
    let match;
    while ((match = fenceRe.exec(text)) !== null) {
      if (match.index > lastIdx) {
        segments.push({ type: "text", value: text.slice(lastIdx, match.index) });
      }
      segments.push({ type: "code", lang: match[1] || "", value: match[2] || "" });
      lastIdx = fenceRe.lastIndex;
    }
    if (lastIdx < text.length) {
      segments.push({ type: "text", value: text.slice(lastIdx) });
    }

    const formatInline = (s) =>
      escapeHtml(s)
        .replace(/`([^`\n]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");

    const htmlParts = [];
    for (const seg of segments) {
      if (seg.type === "code") {
        htmlParts.push(`<pre><code>${escapeHtml(seg.value.trim())}</code></pre>`);
        continue;
      }
      const blocks = seg.value.trim().split(/\n{2,}/);
      for (const blk of blocks) {
        const lines = blk.split("\n").filter((l) => l.trim().length > 0);
        if (!lines.length) continue;
        const isUl = lines.every((l) => /^\s*[-*•]\s+/.test(l));
        const isOl = lines.every((l) => /^\s*\d+[.)]\s+/.test(l));
        if (isUl) {
          htmlParts.push(
            `<ul>${lines.map((l) => `<li>${formatInline(l.replace(/^\s*[-*•]\s+/, ""))}</li>`).join("")}</ul>`
          );
        } else if (isOl) {
          htmlParts.push(
            `<ol>${lines.map((l) => `<li>${formatInline(l.replace(/^\s*\d+[.)]\s+/, ""))}</li>`).join("")}</ol>`
          );
        } else {
          htmlParts.push(`<p>${lines.map((l) => formatInline(l)).join("<br>")}</p>`);
        }
      }
    }
    return htmlParts.join("");
  }

  function fmtTokensShort(n) {
    const num = Math.max(0, Number(n) || 0);
    if (num >= 100000) return `${Math.round(num / 1000)}K`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
    return String(num);
  }

  function buildScoreContextPayload() {
    const audioFile = $("aiAudioFile")?.files?.[0] || null;
    return {
      scoreId: currentMeta?.id || "",
      title: currentMeta?.title || "",
      subtitleCn: sanitizeOriginSubtitle(currentMeta?.subtitleCn),
      subtitleEn: sanitizeOriginSubtitle(currentMeta?.subtitleEn),
      composer: sanitizeCreditName(currentMeta?.composer),
      arranger: sanitizeCreditName(currentMeta?.arranger),
      keySignature: fmtKeySignature(currentMeta?.keySignature),
      timeSignature: fmtTimeSignature(currentMeta?.timeSignature),
      totalMeasures: currentMeta?.totalMeasures || currentMeta?.measureCount || transport.starts.length,
      parts: (currentMeta?.parts || []).map((p) => ({ slug: p.slug, name: p.name })),
      attachedAudioName: audioFile ? audioFile.name : undefined,
    };
  }

  function updateContextMeter(stats) {
    const limit = stats?.limitTokens || defaultContextWindow || 272000;
    const used = stats?.usedTokens || 0;
    const pct = Math.max(0, Math.min(100, Number(stats?.percent ?? (used / limit) * 100)));
    const compactCount = stats?.compactionCount || 0;
    const activeMsgs = stats?.activeMessages || 0;

    if (chatCtxBadge) {
      chatCtxBadge.textContent = `${fmtTokensShort(used)} / ${fmtTokensShort(limit)}`;
      chatCtxBadge.classList.toggle("is-warn", pct >= 70 && pct < 85);
      chatCtxBadge.classList.toggle("is-high", pct >= 85);
      chatCtxBadge.title = `上下文占用：${used.toLocaleString()} / ${limit.toLocaleString()} tokens（${pct.toFixed(1)}%），已压缩 ${compactCount} 次，自动压缩：${stats?.autoCompact === false ? "关闭" : "开启"}`;
    }
    if (chatCtxFill) {
      chatCtxFill.style.width = `${Math.max(used > 0 ? 1.5 : 0, pct).toFixed(2)}%`;
      chatCtxFill.classList.toggle("is-warn", pct >= 70 && pct < 85);
      chatCtxFill.classList.toggle("is-high", pct >= 85);
    }
    if (btnCompactCtx) {
      btnCompactCtx.disabled = chatStreaming || chatCompacting || activeMsgs === 0;
      btnCompactCtx.textContent = chatCompacting ? "压缩中…" : "压缩上下文";
    }
  }

  function scrollChatToBottom() {
    if (chatList) chatList.scrollTop = chatList.scrollHeight;
  }

  function clearChatEmptyState() {
    const empty = chatList?.querySelector(".chat-empty");
    if (empty) empty.remove();
  }

  function showChatEmptyState() {
    if (!chatList) return;
    chatList.innerHTML = `
      <div class="chat-empty">
        <p>在这里直接与模型交流编配方案、调性、乐器分工、段落与踏板细节。</p>
        <p class="chat-empty__sub">上下文窗口 ${fmtTokensShort(defaultContextWindow)}，支持点击「压缩上下文」或输入 <code>/compact</code> 折叠历史；商定后点击上方「开始扒谱」会自动带入全部共识。</p>
      </div>
    `;
  }

  function attachScoreCardElement(parentEl, scoreCard) {
    if (!parentEl || !scoreCard || !scoreCard.scoreId) return;
    const card = document.createElement("div");
    card.className = "chat-score-card";
    card.innerHTML = `
      <div>
        <div class="chat-score-card__title">${escapeHtml(scoreCard.title || "已生成乐谱")}</div>
        <div class="chat-score-card__sub">${scoreCard.totalMeasures || "?"} 小节 · ${scoreCard.partsCount || "?"} 声部 · 已入库</div>
      </div>
      <button class="btn btn--xs btn--primary" type="button">载入画布</button>
    `;
    const btn = card.querySelector("button");
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      btn.textContent = "载入中…";
      try {
        await onLoadScore(scoreCard.scoreId, null);
        closeDrawers();
      } finally {
        btn.disabled = false;
        btn.textContent = "载入画布";
      }
    });
    parentEl.appendChild(card);
  }

  function appendNoticeCard(text, { kind = "info", summary = "" } = {}) {
    if (!chatList) return null;
    clearChatEmptyState();
    const el = document.createElement("div");
    el.className = `chat-notice${kind === "err" ? " chat-notice--err" : kind === "done" ? " chat-notice--done" : ""}`;
    const mainP = document.createElement("div");
    mainP.textContent = text;
    el.appendChild(mainP);
    if (summary) {
      const det = document.createElement("details");
      const sum = document.createElement("summary");
      sum.textContent = "查看压缩保留的音乐共识摘要";
      const body = document.createElement("div");
      body.className = "chat-notice__summary";
      body.textContent = summary;
      det.appendChild(sum);
      det.appendChild(body);
      el.appendChild(det);
    }
    chatList.appendChild(el);
    scrollChatToBottom();
    return el;
  }

  function renderMessageNode(msg) {
    if (!chatList) return null;
    if (msg.role === "system_notice") {
      return appendNoticeCard(msg.content || "系统通知", {
        kind: msg.kind === "compaction" ? "info" : "done",
        summary: msg.summary || "",
      });
    }
    clearChatEmptyState();
    const wrap = document.createElement("div");
    wrap.className = `chat-msg chat-msg--${msg.role === "user" ? "user" : "assistant"}${msg.inContext === false ? " is-archived" : ""}`;
    if (msg.id) wrap.dataset.msgId = msg.id;

    const meta = document.createElement("div");
    meta.className = "chat-msg__meta";
    meta.textContent = msg.role === "user" ? "我" : msg.model || "AI 制谱顾问";
    if (msg.inContext === false) {
      const tag = document.createElement("span");
      tag.className = "chat-msg__tag";
      tag.textContent = "已压缩";
      meta.appendChild(tag);
    }

    const bubble = document.createElement("div");
    bubble.className = "chat-msg__bubble";

    if (msg.reasoning) {
      const det = document.createElement("details");
      det.className = "chat-reasoning";
      const sum = document.createElement("summary");
      sum.textContent = "思考过程";
      const rBody = document.createElement("div");
      rBody.className = "chat-reasoning__body";
      rBody.textContent = msg.reasoning;
      det.appendChild(sum);
      det.appendChild(rBody);
      bubble.appendChild(det);
    }

    const contentDiv = document.createElement("div");
    contentDiv.className = "chat-msg__content";
    contentDiv.innerHTML = renderSafeMarkdown(msg.content || "");
    bubble.appendChild(contentDiv);

    if (msg.scoreCard) {
      attachScoreCardElement(bubble, msg.scoreCard);
    }

    wrap.appendChild(meta);
    wrap.appendChild(bubble);
    chatList.appendChild(wrap);
    scrollChatToBottom();
    return { wrap, bubble, contentDiv };
  }

  function renderSessionHistory(session) {
    if (!chatList) return;
    chatSession = session;
    chatSessionId = session?.sessionId || null;
    if (chatSessionId) {
      try {
        window.localStorage?.setItem("astra.activeChatSessionId", chatSessionId);
      } catch {
        /* ignore */
      }
    }
    const msgs = session?.messages || [];
    if (!msgs.length) {
      showChatEmptyState();
    } else {
      chatList.innerHTML = "";
      for (const m of msgs) renderMessageNode(m);
    }
    updateContextMeter(session?.contextStats);
  }

  async function ensureChatSession(forceNew = false) {
    if (!forceNew && chatSessionId && chatSession) return chatSession;
    if (!forceNew) {
      let savedId = null;
      try {
        savedId = window.localStorage?.getItem("astra.activeChatSessionId");
      } catch {
        /* ignore */
      }
      if (savedId) {
        const existing = await getChatSession(savedId);
        if (existing) {
          renderSessionHistory(existing);
          return existing;
        }
      }
    }
    const created = await createChatSession({ scoreContext: buildScoreContextPayload() });
    renderSessionHistory(created);
    return created;
  }

  function setChatStreamingState(streaming) {
    chatStreaming = streaming;
    if (chatSendBtn) {
      chatSendBtn.textContent = streaming ? "停止" : "发送";
      chatSendBtn.classList.toggle("btn--primary", !streaming);
    }
    if (chatComposerHint) {
      chatComposerHint.textContent = streaming
        ? "模型正在思考并流式回复…"
        : activeJobId
          ? "扒谱进行中，可继续对话或点「纠偏重出」"
          : "对话共识将自动传入扒谱";
    }
    updateContextMeter(chatSession?.contextStats);
  }

  async function runContextCompaction(instructions = "") {
    if (chatStreaming || chatCompacting) return;
    const sess = await ensureChatSession(false);
    if (!sess) return;
    chatCompacting = true;
    updateContextMeter(chatSession?.contextStats);
    try {
      const res = await compactChatSession(sess.sessionId, { instructions });
      const fresh = await getChatSession(sess.sessionId);
      if (fresh) {
        renderSessionHistory(fresh);
      } else if (res.contextStats) {
        updateContextMeter(res.contextStats);
      }
      if (!res.compacted && res.reason) {
        appendNoticeCard(res.reason);
      }
    } catch (err) {
      appendNoticeCard(`上下文压缩失败：${err.message}`, { kind: "err" });
    } finally {
      chatCompacting = false;
      updateContextMeter(chatSession?.contextStats);
    }
  }

  async function sendChatPrompt(overrideText = null) {
    if (chatStreaming) {
      if (chatAbortCtrl) chatAbortCtrl.abort();
      if (chatSessionId) await stopChatSession(chatSessionId);
      return;
    }
    const text = String(overrideText ?? chatInput.value ?? "").trim();
    if (!text) return;

    const sess = await ensureChatSession(false);
    if (!sess) return;
    chatInput.value = "";
    autoResizeChatInput();

    // 若用户输入 /compact，通过流式接口执行并刷新整段历史
    const isCompactCmd = /^\/compact(?:\s|$)/i.test(text);
    if (!isCompactCmd) {
      renderMessageNode({ role: "user", content: text, inContext: true });
    }

    let assistantWrap = null;
    let assistantBubble = null;
    let assistantContentDiv = null;
    let reasoningDetails = null;
    let reasoningBody = null;
    let accContent = "";
    let accReasoning = "";
    let liveNotice = null;

    const ensureAssistantBubble = () => {
      if (assistantWrap) return;
      clearChatEmptyState();
      assistantWrap = document.createElement("div");
      assistantWrap.className = "chat-msg chat-msg--assistant";
      const metaEl = document.createElement("div");
      metaEl.className = "chat-msg__meta";
      metaEl.textContent = $("cfgModel")?.value?.trim() || "AI 制谱顾问";
      assistantBubble = document.createElement("div");
      assistantBubble.className = "chat-msg__bubble";
      assistantContentDiv = document.createElement("div");
      assistantContentDiv.className = "chat-msg__content";
      assistantContentDiv.innerHTML = '<span class="chat-streaming-dot"></span>';
      assistantBubble.appendChild(assistantContentDiv);
      assistantWrap.appendChild(metaEl);
      assistantWrap.appendChild(assistantBubble);
      chatList.appendChild(assistantWrap);
      scrollChatToBottom();
    };

    chatAbortCtrl = new AbortController();
    setChatStreamingState(true);

    try {
      await streamChatMessage(
        sess.sessionId,
        {
          content: text,
          scoreContext: buildScoreContextPayload(),
        },
        (ev) => {
          const d = ev.data || {};
          if (ev.type === "session") {
            if (d.contextStats) {
              if (chatSession) chatSession.contextStats = d.contextStats;
              updateContextMeter(d.contextStats);
            }
            if (!isCompactCmd) ensureAssistantBubble();
          } else if (ev.type === "compact_start") {
            liveNotice = appendNoticeCard(d.message || "正在压缩历史上下文…");
          } else if (ev.type === "compact_done") {
            if (liveNotice) {
              liveNotice.remove();
              liveNotice = null;
            }
            if (d.compacted && d.notice) {
              appendNoticeCard(d.notice.content, { summary: d.notice.summary || d.summary || "" });
              // 同步将此前可见消息标记为已压缩样式
              chatList.querySelectorAll(".chat-msg:not(.is-archived)").forEach((el) => {
                el.classList.add("is-archived");
                const mEl = el.querySelector(".chat-msg__meta");
                if (mEl && !mEl.querySelector(".chat-msg__tag")) {
                  const tag = document.createElement("span");
                  tag.className = "chat-msg__tag";
                  tag.textContent = "已压缩";
                  mEl.appendChild(tag);
                }
              });
            } else if (d.reason) {
              appendNoticeCard(d.reason);
            }
            if (d.contextStats) {
              if (chatSession) chatSession.contextStats = d.contextStats;
              updateContextMeter(d.contextStats);
            }
          } else if (ev.type === "status") {
            if (d.message) appendNoticeCard(d.message);
          } else if (ev.type === "reasoning") {
            ensureAssistantBubble();
            accReasoning += d.text || "";
            if (!reasoningDetails) {
              reasoningDetails = document.createElement("details");
              reasoningDetails.className = "chat-reasoning";
              const sum = document.createElement("summary");
              sum.textContent = "思考过程";
              reasoningBody = document.createElement("div");
              reasoningBody.className = "chat-reasoning__body";
              reasoningDetails.appendChild(sum);
              reasoningDetails.appendChild(reasoningBody);
              assistantBubble.insertBefore(reasoningDetails, assistantContentDiv);
            }
            reasoningBody.textContent = accReasoning;
            reasoningBody.scrollTop = reasoningBody.scrollHeight;
            scrollChatToBottom();
          } else if (ev.type === "delta") {
            ensureAssistantBubble();
            accContent += d.text || "";
            assistantContentDiv.innerHTML = `${renderSafeMarkdown(accContent)}<span class="chat-streaming-dot"></span>`;
            scrollChatToBottom();
          } else if (ev.type === "score_ready" && d.scoreCard) {
            ensureAssistantBubble();
            lastScoreId = d.scoreCard.scoreId;
            loadResultBtn.style.display = "";
            attachScoreCardElement(assistantBubble, d.scoreCard);
            scrollChatToBottom();
          } else if (ev.type === "done") {
            if (assistantContentDiv) {
              const finalText = d.assistantMessage?.content || accContent;
              assistantContentDiv.innerHTML = finalText
                ? renderSafeMarkdown(finalText)
                : d.interrupted
                  ? "<em>已中断回复。</em>"
                  : "";
            }
            if (d.contextStats) {
              if (chatSession) chatSession.contextStats = d.contextStats;
              updateContextMeter(d.contextStats);
            }
          } else if (ev.type === "error") {
            if (assistantWrap && !accContent) assistantWrap.remove();
            appendNoticeCard(d.message || "模型回复失败", { kind: "err" });
          }
        },
        chatAbortCtrl.signal
      );

      // 同步刷新后端会话对象确保本地缓存一致
      const synced = await getChatSession(sess.sessionId);
      if (synced) {
        chatSession = synced;
        updateContextMeter(synced.contextStats);
        if (isCompactCmd) renderSessionHistory(synced);
      }
    } catch (err) {
      if (err?.name !== "AbortError") {
        if (assistantWrap && !accContent) assistantWrap.remove();
        appendNoticeCard(`对话出错：${err.message || String(err)}`, { kind: "err" });
      }
    } finally {
      chatAbortCtrl = null;
      setChatStreamingState(false);
    }
  }

  function autoResizeChatInput() {
    if (!chatInput) return;
    chatInput.style.height = "auto";
    const h = Math.min(112, Math.max(50, chatInput.scrollHeight));
    chatInput.style.height = `${h}px`;
    chatInput.style.overflowY = chatInput.scrollHeight > 112 ? "auto" : "hidden";
  }

  function updateAiParamsSummary() {
    const sum = $("aiParamsSummary");
    if (!sum) return;
    const f = $("aiAudioFile")?.files?.[0];
    const bars = ($("aiBars")?.value || "").trim();
    const inst = ($("aiInstruments")?.value || "").trim();
    const tags = [];
    if (f) tags.push(`附件 ${f.name}`);
    if (bars) tags.push(`${bars} 小节`);
    if (inst) tags.push(inst);
    sum.textContent = tags.length
      ? `扒谱参数与音频附件（${tags.join(" · ")}）`
      : "扒谱参数与音频附件（默认：模型自主小节与乐器）";
  }

  $("aiAudioFile")?.addEventListener("change", updateAiParamsSummary);
  $("aiBars")?.addEventListener("input", updateAiParamsSummary);
  $("aiInstruments")?.addEventListener("input", updateAiParamsSummary);

  if (chatInput) {
    chatInput.addEventListener("input", autoResizeChatInput);
    chatInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendChatPrompt();
      }
    });
  }
  if (chatSendBtn) {
    chatSendBtn.addEventListener("click", () => sendChatPrompt());
  }
  if (btnCompactCtx) {
    btnCompactCtx.addEventListener("click", () => runContextCompaction());
  }
  if (btnNewChat) {
    btnNewChat.addEventListener("click", async () => {
      if (chatStreaming && chatAbortCtrl) chatAbortCtrl.abort();
      if (chatSessionId) await stopChatSession(chatSessionId);
      await ensureChatSession(true);
    });
  }

  async function hydrateAiDrawer() {
    const [h, cfg] = await Promise.all([getHealth(false), getAiConfig()]);
    renderHealthBanner(h);
    if (cfg) {
      defaultContextWindow = Number(cfg.contextWindowTokens) || 272000;
      $("cfgBaseUrl").value = cfg.baseUrl || "";
      $("cfgModel").value = cfg.model || "gpt-6.3-astra";
      $("cfgEffort").value = cfg.reasoningEffort || "medium";
      if ($("cfgContextWindow")) $("cfgContextWindow").value = String(defaultContextWindow);
      if ($("cfgCompactPct")) $("cfgCompactPct").value = String(Math.round((cfg.compactThresholdRatio ?? 0.85) * 100));
      if ($("cfgAutoCompact")) $("cfgAutoCompact").checked = cfg.autoCompact !== false;
      $("cfgHint").textContent = cfg.hasApiKey
        ? `已配置密钥（来源：${cfg.apiKeySource}），上下文上限 ${fmtTokensShort(defaultContextWindow)}，修改后点击保存即刻热生效。`
        : "尚未配置 API Key，请填入密钥并保存。";
    }
    await ensureChatSession(false);

    // 后台刷新模型候选与真实探活
    listAiModels().then((res) => {
      if (!res || !Array.isArray(res.models)) return;
      const dl = $("cfgModelList");
      dl.innerHTML = res.models.map((m) => `<option value="${m.id}"></option>`).join("");
    });
    getHealth(true).then((live) => {
      if (live) renderHealthBanner(live);
    });
  }

  function renderHealthBanner(h) {
    const ai = h && h.ai;
    dot.className = "provider__dot";
    if (ai && ai.ok) dot.classList.add("is-ok");
    else if (ai && ai.configured && ai.reachable === null) dot.classList.add("is-ok");
    else if (ai && ai.reachable === false) dot.classList.add("is-bad");
    provName.textContent = "OpenAI-Compatible API";
    provSub.textContent = ai
      ? `${ai.baseUrl || "—"} · ${ai.model || "—"} (${ai.reasoningEffort || "medium"})${ai.modelAvailable === true ? " · 在线" : ai.configured ? "" : " · 未配置密钥"}`
      : "本地服务不可达";
  }

  $("btnSaveAiCfg").addEventListener("click", async () => {
    const hint = $("cfgHint");
    hint.textContent = "正在保存配置…";
    try {
      const ctxVal = Number($("cfgContextWindow")?.value || 272000);
      const compactPct = Number($("cfgCompactPct")?.value || 85);
      const patch = {
        baseUrl: $("cfgBaseUrl").value.trim(),
        model: $("cfgModel").value.trim(),
        reasoningEffort: $("cfgEffort").value,
        contextWindowTokens: Number.isFinite(ctxVal) ? ctxVal : 272000,
        autoCompact: Boolean($("cfgAutoCompact")?.checked),
        compactThresholdRatio: Number.isFinite(compactPct) ? Math.max(0.5, Math.min(0.98, compactPct / 100)) : 0.85,
      };
      const keyVal = $("cfgApiKey").value.trim();
      if (keyVal) patch.apiKey = keyVal;
      const saved = await updateAiConfig(patch);
      if (saved?.config?.contextWindowTokens) {
        defaultContextWindow = saved.config.contextWindowTokens;
      }
      $("cfgApiKey").value = "";
      hint.textContent = "配置已保存，正在重新探活…";
      const live = await getHealth(true);
      renderHealthBanner(live);
      if (chatSessionId) {
        const fresh = await getChatSession(chatSessionId);
        if (fresh) updateContextMeter(fresh.contextStats);
      }
      hint.textContent = live?.ai?.ok
        ? `连通正常（HTTP ${live.ai.statusCode}，${live.ai.modelsCount} 个模型，上下文 ${fmtTokensShort(defaultContextWindow)}）`
        : `已保存，探活返回：${live?.ai?.error || "请检查网关"}`;
    } catch (err) {
      hint.textContent = `保存失败：${err.message}`;
    }
  });

  $("btnTestAiCfg").addEventListener("click", async () => {
    const hint = $("cfgHint");
    hint.textContent = "正在测试网关连通性…";
    const overrides = {
      baseUrl: $("cfgBaseUrl").value.trim() || undefined,
      model: $("cfgModel").value.trim() || undefined,
      reasoningEffort: $("cfgEffort").value || undefined,
    };
    const keyVal = $("cfgApiKey").value.trim();
    if (keyVal) overrides.apiKey = keyVal;
    const res = await testAiConnection(overrides);
    hint.textContent = res.ok
      ? `测试通过！延迟 ${res.latencyMs} ms，共 ${res.modelsCount} 个模型，${res.model}${res.modelAvailable ? " 在线" : ""}`
      : `测试未通过：${res.error || "连接失败"}`;
  });

  function ensureJobProgressBubble(titleText) {
    clearChatEmptyState();
    const wrap = document.createElement("div");
    wrap.className = "chat-msg chat-msg--assistant";
    const metaEl = document.createElement("div");
    metaEl.className = "chat-msg__meta";
    metaEl.textContent = "AI 扒谱流水线";
    const bubble = document.createElement("div");
    bubble.className = "chat-msg__bubble";
    const linesBox = document.createElement("div");
    linesBox.className = "chat-msg__content";
    const headP = document.createElement("p");
    headP.textContent = titleText;
    linesBox.appendChild(headP);
    bubble.appendChild(linesBox);
    wrap.appendChild(metaEl);
    wrap.appendChild(bubble);
    chatList.appendChild(wrap);
    scrollChatToBottom();
    return { wrap, bubble, linesBox, deltaP: null };
  }

  function appendJobLogLine(text) {
    if (!activeJobCard) activeJobCard = ensureJobProgressBubble("扒谱任务执行中…");
    const p = document.createElement("p");
    p.textContent = text;
    activeJobCard.linesBox.appendChild(p);
    scrollChatToBottom();
    return p;
  }

  function finishJob(keepJobId = true) {
    if (keepJobId && activeJobId) lastFinishedJobId = activeJobId;
    activeJobId = null;
    startBtn.disabled = false;
    stopBtn.disabled = true;
    if (closeStream) {
      closeStream();
      closeStream = null;
    }
    setChatStreamingState(chatStreaming);
  }

  function attachJobStream(jobId) {
    if (closeStream) closeStream();
    deltaChars = 0;
    closeStream = subscribeTranscribe(jobId, (ev) => {
      const d = ev.data || {};
      if (ev.type === "status") {
        appendJobLogLine(`状态：${d.message || d.status || ""}`);
        if (d.status === "interrupted") finishJob(true);
      } else if (ev.type === "log") {
        appendJobLogLine(d.message || JSON.stringify(d));
      } else if (ev.type === "reasoning") {
        if (d.text) appendJobLogLine(`推理：${d.text.slice(0, 140)}`);
      } else if (ev.type === "delta") {
        deltaChars = d.totalChars || deltaChars + (d.text ? d.text.length : 0);
        if (!activeJobCard) activeJobCard = ensureJobProgressBubble("扒谱任务执行中…");
        if (!activeJobCard.deltaP) {
          activeJobCard.deltaP = appendJobLogLine("");
        }
        activeJobCard.deltaP.textContent = `模型流式制谱中… 已接收 ${deltaChars} 字符`;
        scrollChatToBottom();
      } else if (ev.type === "artifact") {
        const desc = Array.isArray(d.artifacts)
          ? `已生成 ${d.artifacts.length} 个文件（${d.totalMeasures || "?"} 小节，${d.partsCount || "?"} 声部）`
          : `已生成：${d.path || "中间产物"}`;
        appendJobLogLine(desc);
      } else if (ev.type === "done") {
        lastScoreId = d.scoreId || d.meta?.id || null;
        if (lastScoreId) {
          loadResultBtn.style.display = "";
          if (activeJobCard) {
            attachScoreCardElement(activeJobCard.bubble, {
              scoreId: lastScoreId,
              title: d.meta?.title || "扒谱成品",
              totalMeasures: d.meta?.totalMeasures || d.meta?.measureCount,
              partsCount: (d.meta?.parts || []).length,
            });
          }
        }
        if (steerBtn) steerBtn.style.display = "";
        scrollChatToBottom();
        finishJob(true);
      } else if (ev.type === "error") {
        appendNoticeCard(d.message || "扒谱失败", { kind: "err" });
        finishJob(true);
      }
    });
  }

  startBtn.addEventListener("click", async () => {
    if (activeJobId) return;
    const sess = await ensureChatSession(false);
    startBtn.disabled = true;
    loadResultBtn.style.display = "none";

    // 若用户在统一对话框输入框里写好了要求尚未发送，直接作为本次扒谱要求并展示在对话流中
    const draftPrompt = (chatInput?.value || "").trim();
    if (draftPrompt && !/^\/compact(?:\s|$)/i.test(draftPrompt)) {
      renderMessageNode({ role: "user", content: draftPrompt, inContext: true });
      chatInput.value = "";
      autoResizeChatInput();
    }
    const prompt = draftPrompt && !/^\/compact(?:\s|$)/i.test(draftPrompt) ? draftPrompt : "";
    const mode = $("aiMode").value || "openai";
    const barsRaw = $("aiBars").value.trim();
    const bars = barsRaw && !/^(?:auto|自动|模型自主|模型决定|不限)$/i.test(barsRaw) ? barsRaw : "";
    const instRaw = $("aiInstruments").value.trim();
    const instruments =
      instRaw && !/^(?:auto|自动|模型自主|模型决定|不限)$/i.test(instRaw) ? instRaw : "auto";
    const audioFile = $("aiAudioFile").files?.[0] || null;
    const hasDialogHistory = Boolean(sess?.contextStats?.totalMessages > 0 || sess?.compactedSummary);

    activeJobCard = ensureJobProgressBubble(
      hasDialogHistory
        ? "已携带对话共识，正在创建 OpenAI 兼容扒谱任务…"
        : "正在创建 OpenAI 兼容扒谱任务…"
    );

    try {
      let payload;
      if (audioFile) {
        const fd = new FormData();
        fd.append("file", audioFile);
        if (prompt) fd.append("prompt", prompt);
        fd.append("mode", mode);
        if (bars) fd.append("measuresHint", bars);
        fd.append("instruments", instruments);
        if (sess?.sessionId) fd.append("chatSessionId", sess.sessionId);
        payload = fd;
      } else {
        payload = {
          prompt: prompt || (hasDialogHistory ? "" : `为《${currentMeta.title}》创作精炼高质量总谱与独立分谱`),
          mode,
          measuresHint: bars || undefined,
          instruments,
          chatSessionId: sess?.sessionId || undefined,
          title: prompt || hasDialogHistory ? undefined : currentMeta.title,
        };
      }

      const data = await startTranscribe(payload);
      const job = data.job || data;
      activeJobId = job.jobId || job.id;
      lastFinishedJobId = activeJobId;
      stopBtn.disabled = false;
      if (steerBtn) steerBtn.style.display = "";
      appendJobLogLine(`任务 ${activeJobId} 已建立（模型 ${job.model || "gpt-6.3-astra"} / ${job.reasoningEffort || "medium"}）`);
      attachJobStream(activeJobId);
    } catch (err) {
      appendNoticeCard(err.message || String(err), { kind: "err" });
      startBtn.disabled = false;
    }
  });

  stopBtn.addEventListener("click", async () => {
    if (!activeJobId) return;
    await interruptTranscribe(activeJobId);
    appendNoticeCard("已发送中断指令。");
    finishJob(true);
  });

  if (steerBtn) {
    steerBtn.addEventListener("click", async () => {
      const targetJob = activeJobId || lastFinishedJobId;
      const text = (chatInput?.value || "").trim();
      if (!targetJob || !text) {
        chatInput?.focus();
        return;
      }
      renderMessageNode({ role: "user", content: `【纠偏修订】${text}`, inContext: true });
      chatInput.value = "";
      autoResizeChatInput();
      steerBtn.disabled = true;
      activeJobCard = ensureJobProgressBubble("已提交纠偏指令，正在修订乐谱…");
      try {
        await steerTranscribe(targetJob, text);
        activeJobId = targetJob;
        startBtn.disabled = true;
        stopBtn.disabled = false;
        if (!closeStream) attachJobStream(targetJob);
      } catch (err) {
        appendNoticeCard(`纠偏失败：${err.message}`, { kind: "err" });
      } finally {
        steerBtn.disabled = false;
      }
    });
  }

  loadResultBtn.addEventListener("click", async () => {
    if (!lastScoreId) return;
    loadResultBtn.disabled = true;
    try {
      await onLoadScore(lastScoreId, null);
      closeDrawers();
    } finally {
      loadResultBtn.disabled = false;
    }
  });

  // 初始渲染当前曲目头部与刻度
  renderScoreHeaderAndTicks(meta, null);

  return {
    updateChrome,
    openDrawer,
    closeDrawers,
    reveal,
    setScoreState: renderScoreHeaderAndTicks,
  };
}
