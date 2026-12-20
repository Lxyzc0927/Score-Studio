import {
  deleteScore,
  downloadSoundFont,
  getFlStudioStatus,
  getInstruments,
  getScoreLibrary,
  getSoundFontPresets,
  getSoundFonts,
  getVstStatus,
  launchFlStudio,
  openScoreInFlStudio,
  openVstEditor,
  syncFlStudioSoundFont,
  testVstNote,
  uploadScoreFile,
  webEdition,
} from "./api.js";
import { GM_INSTRUMENT_GROUPS } from "./gm-instruments.js";
import { setupControlHints } from "./control-hints.js";
import { setupScoreNavigation } from "./score-navigation.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sanitizeOriginSubtitle(value) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  if (
    /^(?:无|暂无|未知|不详|单曲|独立单曲|原创|原创单曲|纯音乐|器乐曲|钢琴曲|未标注)$/i.test(s) ||
    /^(?:none|n\/a|na|null|undefined|unknown|single|original|original\s+single|standalone|untitled|-+|—+)$/i.test(s) ||
    /^imported\s+midi$/i.test(s)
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
    /^astra\s+score\s+studio$/i.test(s) ||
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
  document.getElementById("stageTools").style.setProperty("--tools-scale", Math.max(1, scale));
}

function fmtTime(seconds) {
  const s = Math.max(0, Math.floor(seconds + 1e-6));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function fmtKeySignature(ks) {
  if (!ks) return "A major";
  if (typeof ks === "string") return ks;
  // 同一调号对应的大小调主音不同，例如一个降号对应 F 大调或 D 小调。
  const names = ks.mode === "minor"
    ? ["Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#", "G#", "D#", "A#"]
    : ["Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#"];
  const name = names[7 + Math.max(-7, Math.min(7, Number(ks.fifths) || 0))];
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

export function setupUI({ transport, audio, view, meta, activePartSlug = null, onLoadScore }) {
  const $ = (id) => document.getElementById(id);
  if (webEdition) {
    $("uploadHint").textContent = "网页版提供示范乐谱。请使用本地版导入和管理自己的曲目。";
  }
  const showPosition = setupControlHints($("controlHint"));
  const scoreNavigation = setupScoreNavigation({ view, transport, rangeEl: $("scoreRange"), showPosition, fmtTime });

  let currentMeta = meta;
  let currentPartSlug = null;
  let gmCatalog = [];
  let partVstPresets = [];
  let gmPresets = [];
  let tickEls = [];
  let currentLibrary = { scores: [] };
  let pendingDeleteId = null;
  let deletingScoreId = null;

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
    currentPartSlug = scoreMeta.parts?.length > 1 ? activePartSlug : null;
    manualLivePedal = false;

    const isEmpty = Boolean(scoreMeta?.isEmpty);
    const emptyBanner = $("scoreEmpty");
    if (emptyBanner) emptyBanner.style.display = isEmpty ? "flex" : "none";

    const totalBars = isEmpty ? 0 : scoreMeta.totalMeasures || scoreMeta.measureCount || transport.starts.length;
    const cn = isEmpty ? "" : sanitizeOriginSubtitle(scoreMeta.subtitleCn);
    const en = isEmpty ? "" : sanitizeOriginSubtitle(scoreMeta.subtitleEn);

    $("scoreTitle").textContent = isEmpty ? "暂无曲目" : scoreMeta.title || "Untitled Score";
    const subRow = $("subtitleRow");
    if (subRow) subRow.style.display = cn || en ? "" : "none";
    $("scoreSubtitleCn").textContent = cn;
    $("scoreSubtitleCn").style.display = cn ? "" : "none";
    $("scoreSubtitleEn").textContent = en;
    $("scoreSubtitleEn").style.display = en ? "" : "none";
    const subRule = $("subtitleRule");
    if (subRule) subRule.style.display = cn && en ? "" : "none";

    const composer = isEmpty ? "" : sanitizeCreditName(scoreMeta.composer);
    const arranger = isEmpty ? "" : sanitizeCreditName(scoreMeta.arranger);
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
    $("timeTotal").textContent = isEmpty ? "0:00" : fmtTime(transport.total);

    $("mixKey").textContent = isEmpty ? "—" : fmtKeySignature(scoreMeta.keySignature);
    $("mixTime").textContent = isEmpty ? "—" : fmtTimeSignature(scoreMeta.timeSignature);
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
      el.dataset.hint = `${s.label || s.name || ""} (第 ${startMeasure} 小节)`;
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
    if (currentMeta?.isEmpty) {
      soloWrap.style.display = "none";
      soloToggle.checked = false;
      return;
    }
    const parts = currentMeta.parts || [];

    const makePill = (label, slug) => {
      const btn = document.createElement("button");
      btn.className = "pill" + (currentPartSlug === slug ? " is-active" : "");
      btn.setAttribute("aria-pressed", String(currentPartSlug === slug));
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

    const viewingSingleOfMulti = parts.length > 1 && Boolean(transport.viewedPartId);
    soloWrap.style.display = viewingSingleOfMulti ? "flex" : "none";
    soloToggle.checked = viewingSingleOfMulti && Boolean(transport.soloViewedPartId);
  }

  $("soloViewToggle").addEventListener("change", (e) => {
    manualLivePedal = false;
    transport.setViewedPartId(transport.viewedPartId, e.target.checked);
    renderEnsemblePanel();
  });

  const ensemble = audio.ensemble;
  function renderEnsemblePanel() {
    const panel = $("ensemblePanel");
    const indicator = $("ensembleIndicator");
    const multi = audio.parts.size > 1;
    panel.hidden = !multi;
    indicator.hidden = !multi;
    if (!multi) return;
    const count = ensemble.routes.size;
    const base = audio.parts.size - count;
    const label = count ? count + " 路 VST3" + (base ? " · " + base + " 路音库" : "") : "分声部配器";
    const status = ensemble.busy ? "正在载入 " + ensemble.requested.size + " 路音源" :
      ensemble.error ? "检查声部音源" : label;
    const mode = transport.soloViewedPartId ? "分谱独奏" : "分谱带伴奏";
    indicator.textContent = transport.viewedPartId ? mode + " · " + status : status;
    $("ensembleTitle").textContent = status;
    for (const el of [panel, indicator]) {
      el.classList.toggle("is-loading", ensemble.busy);
      el.classList.toggle("is-error", Boolean(ensemble.error));
    }
    $("ensembleMessage").textContent = ensemble.error ||
      (ensemble.busy ? "正在准备本机音源。现在就可以用音库预听。" :
      "每行可单独选择音库或 VST3 预设。点乐器名可用下方键盘试奏。");
    $("ensembleRetry").hidden = !ensemble.error;
    $("ensembleRestore").hidden = !ensemble.defaults.size;
    $("ensembleRestore").disabled = ensemble.busy;
    $("ensembleLocal").disabled = ensemble.busy || (!count && !ensemble.error);
  }
  function selectTarget(id) {
    const p = audio.parts.get(id);
    if (!p) return;
    audio.ensembleTarget = id;
    syncStageInstrumentToPart(p.slug);
    stageInstBtn.dataset.hint = p.name + " · 键盘试奏";
    for (const button of $("mixerList").querySelectorAll("[data-target]")) {
      button.closest(".part-row").classList.toggle("is-target", button.dataset.target === id);
    }
  }
  $("ensembleIndicator").addEventListener("click", () => openDrawer("mix"));
  $("ensembleRestore").addEventListener("click", () => {
    transport.pause();
    ensemble.apply(ensemble.defaults);
  });
  $("ensembleLocal").addEventListener("click", () => {
    transport.pause();
    ensemble.apply(new Map());
  });
  $("ensembleRetry").addEventListener("click", () => {
    transport.pause();
    ensemble.apply(ensemble.requested);
  });
  ensemble.notify = () => {
    renderMixerRows();
    if (!ensemble.busy && audio.parts.size > 1) selectTarget(audio.ensembleTarget);
  };

  function renderMixerRows() {
    const list = $("mixerList");
    if (!list) return;
    renderEnsemblePanel();
    list.innerHTML = "";
    if (currentMeta?.isEmpty) {
      list.innerHTML = '<p class="drawer__hint">当前未加载曲目。</p>';
      return;
    }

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
            <button class="mini-btn ${audio.handMuted[item.hand] ? "is-mute" : ""}" data-hmute="${item.hand}" data-hint="静音" aria-label="静音${item.name}">M</button>
            <button class="mini-btn ${audio.handSolo[item.hand] ? "is-solo" : ""}" data-hsolo="${item.hand}" data-hint="独奏" aria-label="独奏${item.name}">S</button>
          </div>
          <input class="part-vol" type="range" min="0" max="100" value="${Math.round((audio.volume[item.hand] ?? 0.82) * 100)}" aria-label="${item.name} 音量" data-hvol="${item.hand}">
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

    // 若曲目带有 FL 工程原配音库（如 Moonlight），在混音列表顶部提供一键匹配状态条
    if (currentMeta?.preferredSoundFont) {
      const isMatched = audio.soundFontUrl === currentMeta.preferredSoundFont;
      const bar = document.createElement("div");
      bar.className = `fl-match-bar${isMatched ? " is-matched" : ""}`;
      bar.innerHTML = isMatched
        ? `<div class="fl-match-bar__text"><strong>✓ 已匹配 FL 工程原配音色</strong><span>${currentMeta.flProject || "FL 工程"} · Kontakt 8 + DirectWave + 实录管弦</span></div>
           <button class="btn btn--sm" type="button" id="btnResetFlMatch">重置默认配比</button>`
        : `<div class="fl-match-bar__text"><strong>检测到对应 FL 工程原配音色</strong><span>${currentMeta.flProject || "FL 工程"} · 15 声部 Kontakt 8 / 实录管弦</span></div>
           <button class="btn btn--sm" type="button" id="btnApplyFlMatch">一键匹配音色</button>`;
      list.appendChild(bar);
      bar.querySelector("#btnApplyFlMatch, #btnResetFlMatch")?.addEventListener("click", () => {
        applyFlProjectMatch();
      });
    }

    // 同一插件的各个预设可能具有相同的 GM 程序号，必须用目录中的完整 ID 分配。
    const banks = new Map();
    for (const pr of partVstPresets) {
      if (!pr.ready) continue;
      const group = pr.pluginId === "kontakt8" ? "Kontakt 8 · " + pr.library : pr.library;
      if (!banks.has(group)) banks.set(group, []);
      banks.get(group).push(pr);
    }
    const groupedVst = [...banks].map(([name, presets]) =>
      '<optgroup label="' + escapeHtml(name) + '">' + presets.map((pr) =>
        '<option value="' + escapeHtml(pr.value) + '">' + escapeHtml(pr.displayName || pr.name) + '</option>'
      ).join("") + '</optgroup>').join("");
    for (const p of parts) {
      const state = audio.parts.get(p.id) || {
        id: p.id,
        channel: p.channel ?? 0,
        program: p.gmProgram ?? 0,
        volume: p.defaultVolume ?? 0.85,
        muted: false,
        solo: false,
        isPercussion: Boolean(p.isPercussion),
      };

      const row = document.createElement("div");
      row.className = "part-row part-row--wrap";

      const gmOpts = state.isPercussion
        ? '<option value="0">GM Ch10 标准爵士鼓组</option>'
        : (gmPresets.length > 1
            ? gmPresets
                .filter((g) => !g.isPercussion && g.bank === 0)
                .map(
                  (g) =>
                    `<option value="${g.program}" ${g.program === state.program ? "selected" : ""}>P${g.program} · ${escapeHtml(g.cnName ? `${g.cnName} (${g.name})` : g.name)}</option>`
                )
                .join("")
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
                    `<option value="${g.program}" ${g.program === state.program ? "selected" : ""}>GM ${g.program} · ${escapeHtml(g.name)}</option>`
                )
                .join(""));

      const assigned = ensemble.routes.get(p.id);
      const preset = partVstPresets.find((v) => v.value === assigned);
      const synthName = assigned ? ({ kontakt8: "Kontakt 8", agml: "Ample Guitar", abpl: "Ample Bass" }[assigned.split(":")[1]] || "VST3") : "GM " + state.program;
      row.classList.toggle("is-vst", Boolean(assigned));
      row.classList.toggle("is-target", audio.ensembleTarget === p.id);
      row.innerHTML = `
        <span class="part-dot"></span>
        <div class="part-info">
          <button type="button" class="part-name" data-target="${escapeHtml(p.id)}" data-hint="设为键盘试奏声部">${escapeHtml(p.name || p.slug)}</button>
          <span class="part-sub">Ch ${state.channel + 1} · ${synthName}</span>
        </div>
        <div class="part-controls">
          <button class="mini-btn ${state.muted ? "is-mute" : ""}" data-pmute="${escapeHtml(p.id)}" data-hint="静音" aria-label="静音${escapeHtml(p.name || p.slug)}" aria-pressed="${state.muted}">M</button>
          <button class="mini-btn ${state.solo ? "is-solo" : ""}" data-psolo="${escapeHtml(p.id)}" data-hint="独奏" aria-label="独奏${escapeHtml(p.name || p.slug)}" aria-pressed="${state.solo}">S</button>
        </div>
        <input class="part-vol" type="range" min="0" max="100" value="${Math.round(state.volume * 100)}" aria-label="${escapeHtml(p.name || p.slug)} 音量" data-pvol="${escapeHtml(p.id)}">
        <select class="part-gm" aria-label="${escapeHtml(p.name || p.slug)} 音色" data-pgm="${escapeHtml(p.id)}" ${ensemble.busy ? "disabled" : ""}>
          <optgroup label="当前音库 · GM">${gmOpts}</optgroup>${groupedVst}
        </select>
      `;
      row.querySelector(".part-dot").style.backgroundColor = p.color || "#b93b5d";
      const menu = row.querySelector("select");
      if (assigned && !preset) menu.add(new Option(ensemble.names?.get(p.id) || synthName, assigned));
      if (!assigned && !Array.from(menu.options).some((o) => o.value === String(state.program))) {
        menu.add(new Option("GM " + state.program + " · " + p.name, String(state.program)), 0);
      }
      menu.value = assigned || String(state.isPercussion ? 0 : state.program);
      row.querySelector(".part-name").addEventListener("click", () => selectTarget(p.id));
      list.appendChild(row);
    }

    list.querySelectorAll("[data-pmute]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.pmute;
        const cur = audio.parts.get(id);
        if (!cur) return;
        audio.setPartState(id, { muted: !cur.muted });
        btn.classList.toggle("is-mute", cur.muted);
        btn.setAttribute("aria-pressed", String(cur.muted));
      });
    });
    list.querySelectorAll("[data-psolo]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.psolo;
        const cur = audio.parts.get(id);
        if (!cur) return;
        audio.setPartState(id, { solo: !cur.solo });
        btn.classList.toggle("is-solo", cur.solo);
        btn.setAttribute("aria-pressed", String(cur.solo));
      });
    });
    list.querySelectorAll("[data-pvol]").forEach((inp) => {
      inp.addEventListener("input", () => {
        audio.setPartState(inp.dataset.pvol, { volume: Number(inp.value) / 100 });
      });
    });
    list.querySelectorAll("[data-pgm]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        const id = sel.dataset.pgm;
        const value = sel.value;
        const isVst = value.startsWith("vst:");
        if (isVst || ensemble.routes.has(id)) {
          transport.pause();
          const changed = await ensemble.change(id, isVst ? value : null);
          if (!changed) return;
        }
        if (!isVst) audio.setPartState(id, { bank: 0, program: Number(value) });
        selectTarget(id);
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

  // ---------- Layer 3 · 延音踏板后的可搜索动态音库乐器选择器 ----------
  const stageInstWrap = $("stageInstWrap");
  const stageInstBtn = $("stageInstBtn");
  const stageInstLabel = $("stageInstrumentLabel");
  const stageInstPopover = $("stageInstPopover");
  const stageInstSfName = $("stageInstSfName");
  const stageInstCount = $("stageInstCount");
  const stageInstSearch = $("stageInstSearch");
  const stageInstList = $("stageInstList");

  let activeSfPresets = [];
  let activeSfTitle = "当前音库";
  let activeBankUrl = "";
  let activeVstUnlinkedCount = 0;
  let stageNoticeText = "";
  let stageSelectionVersion = 0;
  let catalogVersion = 0;
  let editorPollTimer = null;
  let selectedStagePresetValue = "sf:0:0";
  let filteredStagePresets = [];
  let focusedStageIdx = -1;

  audio.onCloudUnavailable = () => {
    transport.pause();
    selectedStagePresetValue = "";
    stageNoticeText = "云端连接已结束，已恢复网页音源。点选音色可重新连接。";
    $("soundfontHint").textContent = stageNoticeText;
    updateStageInstTrigger(null,"重新选择云端音色");
    renderStageInstList(stageInstSearch?.value);
  };

  audio.onVstUnavailable = () => {
    selectedStagePresetValue = "";
    stageNoticeText = "本机音源已断开或被其他页面切换，已恢复本地播放。可重新选择音色。";
    updateStageInstTrigger(null, "本地播放 · 重新选择音色");
    renderStageInstList(stageInstSearch?.value);
    if ($("vstHostHint")) $("vstHostHint").textContent = stageNoticeText;
    if (transport.playing) transport.syncScheduleHead();
  };

  function buildFallbackPresets() {
    const out = [];
    for (const grp of GM_INSTRUMENT_GROUPS) {
      for (const item of grp.items) {
        const isPercussion = Boolean(item.isPercussion);
        const bank = isPercussion ? 128 : 0;
        const program = Number(item.program || 0);
        out.push({
          bank,
          program,
          name: item.name,
          cnName: item.name,
          displayName: item.name,
          shortLabel: item.name,
          group: grp.group,
          isPercussion,
          isNativeFl: false,
          value: isPercussion ? `perc:${program}` : `sf:0:${program}`,
        });
      }
    }
    return out;
  }

  function findPresetBySelection(presets, val) {
    if (!presets.length) return null;
    const exact = presets.find((p) => p.value === val);
    if (exact) return exact;
    if (val && val.startsWith("sf:")) {
      const parts = val.split(":");
      const prog = Number(parts[2] || 0);
      const sameProg = presets.find((p) => !p.isPercussion && p.bank === 0 && p.program === prog);
      if (sameProg) return sameProg;
    }
    return presets[0];
  }

  function updateStageInstTrigger(preset, customText = "") {
    if (!stageInstLabel) return;
    if (customText) {
      stageInstLabel.textContent = customText;
      if (stageInstBtn) stageInstBtn.dataset.hint = customText;
      return;
    }
    stageInstLabel.textContent = preset ? (preset.shortLabel || preset.name) : "内置谐波合成器";
    if (stageInstBtn && preset) {
      stageInstBtn.dataset.hint = `当前音色 · ${preset.displayName || preset.name}`;
    }
  }

  function startVstEditorPolling() {
    if (editorPollTimer) clearInterval(editorPollTimer);
    let ticks = 0;
    editorPollTimer = setInterval(async () => {
      ticks++;
      if (ticks > 360) {
        clearInterval(editorPollTimer);
        editorPollTimer = null;
        return;
      }
      const st = await getVstStatus();
      if (st) renderVstHostPanel(st);
      if (st && !st.editorOpen) {
        clearInterval(editorPollTimer);
        editorPollTimer = null;
        stageNoticeText = "Kontakt 8 窗口已关闭，若您加载了新音色已自动收藏为永久「直出」预设！";
        if (activeBankUrl && activeBankUrl.startsWith("vst:")) {
          await refreshSoundFontPresets(activeBankUrl);
        }
        const sfData = await getSoundFonts();
        if (sfData) renderSoundFontPanel(sfData);
      }
    }, 1200);
  }

  async function selectStagePreset(preset, { close = true } = {}) {
    if (!preset || (audio.parts.size > 1 && ensemble.busy)) return;
    const target = audio.parts.size > 1 ? audio.parts.get(audio.ensembleTarget) : null;
    const version = ++stageSelectionVersion;

    if (preset.cloud) {
      const hint = $("soundfontHint");
      const label = preset.shortLabel;
      stageNoticeText = hint.textContent = `正在连接「${label}」… 首次加载可能需要一些时间。`;
      updateStageInstTrigger(null,`载入 ${label}…`);
      selectedStagePresetValue = "";
      renderStageInstList(stageInstSearch?.value);
      try {
        if (!await audio.useCloud(preset.value) || version !== stageSelectionVersion) return;
        selectedStagePresetValue = preset.value;
        stageNoticeText = "";
        hint.textContent = `「${label}」已连接，键盘和曲谱均由服务器演奏。点击「选择音色」切换预设。`;
        updateStageInstTrigger(preset);
        if (transport.playing) transport.syncScheduleHead();
        if (close) closeStageInstPopover();
      } catch {
        if (version !== stageSelectionVersion) return;
        stageNoticeText = hint.textContent = "云端暂时无法连接，已恢复网页音源。请重新选择音色。";
        updateStageInstTrigger(null,"重新选择云端音色");
      }
      renderStageInstList(stageInstSearch?.value);
      return;
    }

    // 本机 VST3 / Kontakt 8 音色热切换（免开 FL Studio）
    if (preset.isVst) {
      const bankId = activeBankUrl && activeBankUrl.startsWith("vst:")
        ? activeBankUrl
        : `vst:${preset.pluginId || "kontakt8"}`;
      const hint = $("vstHostHint");
      const sfHint = $("soundfontHint");
      const labelShort = preset.shortLabel || preset.name;
      updateStageInstTrigger(preset, `载入 ${labelShort}…`);
      if (!target) {
        stageNoticeText = `正在载入「${labelShort}」。可继续播放，也可改选其他音色。`;
        renderStageInstList(stageInstSearch?.value);
      }
      if (hint) {
        hint.textContent = preset.ready
          ? `正在载入「${preset.displayName}」…`
          : `正在免开 FL Studio 弹出 Kontakt 8 窗口以便载入并收藏「${preset.name}」…`;
      }
      if (sfHint) sfHint.textContent = hint ? hint.textContent : `正在载入 ${labelShort}…`;
      try {
        if (audio.parts.size > 1) transport.pause();
        const res = await audio.useVstPreset(bankId, preset.value);
        if (version !== stageSelectionVersion || !res) return;
        if (res?.status) renderVstHostPanel(res.status);
        if (res?.needsEditorPick) {
          updateStageInstTrigger(null, "等待选择音色");
          stageNoticeText = res.message || `请在弹出的 Kontakt 8 窗口中双击「${preset.name}」，关闭窗口后将自动收藏为永久直出音色。`;
          if (hint) hint.textContent = stageNoticeText;
          if (sfHint) sfHint.textContent = stageNoticeText;
          renderStageInstList(stageInstSearch ? stageInstSearch.value : "");
          startVstEditorPolling();
        } else {
          selectedStagePresetValue = preset.value;
          updateStageInstTrigger(preset);
          if (!target && transport.playing) transport.syncScheduleHead();
          stageNoticeText = "";
          const sec = res?.elapsedSec != null ? ` (${res.elapsedSec}s)` : "";
          const okMsg = res.partName ? `已给${res.partName}分配「${preset.displayName}」，其余声部保持原配器。` :
            `已载入「${preset.displayName}」${sec}，可以弹奏键盘或按空格播放。`;
          if (hint) hint.textContent = okMsg;
          if (sfHint) sfHint.textContent = okMsg;
          if (close) closeStageInstPopover();
          else renderStageInstList(stageInstSearch ? stageInstSearch.value : "");
        }
      } catch (err) {
        if (version !== stageSelectionVersion) return;
        if (target) selectTarget(target.id);
        else {
          selectedStagePresetValue = "";
          updateStageInstTrigger(null, "本地播放 · 重新选择音色");
        }
        stageNoticeText = `加载失败：${err.message}`;
        if (hint) hint.textContent = stageNoticeText;
        if (sfHint) sfHint.textContent = stageNoticeText;
        renderStageInstList(stageInstSearch ? stageInstSearch.value : "");
      }
      return;
    }

    selectedStagePresetValue = preset.value;
    if (target) {
      if (ensemble.routes.has(target.id)) {
        transport.pause();
        if (!await ensemble.change(target.id, null)) return;
      }
      audio.setPartState(target.id, { bank: preset.isPercussion ? 0 : preset.bank, program: preset.program });
      selectedStagePresetValue = preset.value;
      renderMixerRows();
    }
    stageNoticeText = "";
    updateStageInstTrigger(preset);
    audio.setKeyboardInstrument({
      bank: preset.isPercussion ? 0 : preset.bank,
      program: preset.program,
      isPercussion: Boolean(preset.isPercussion),
    });
    if (close) closeStageInstPopover();
    else renderStageInstList(stageInstSearch ? stageInstSearch.value : "");
  }

  function renderStageInstList(query = "") {
    if (!stageInstList) return;
    const q = String(query || "").trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

    const target = audio.parts.size > 1 ? audio.parts.get(audio.ensembleTarget) : null;
    const matched = activeSfPresets.filter((p) => {
      if (target && !p.isVst && Boolean(p.isPercussion) !== target.isPercussion) return false;
      if (target && p.isVst && !p.ready) return false;
      if (!tokens.length) return true;
      const code = p.cloud ? (p.isPercussion ? "云端 打击乐 drum perc" : "云端")
        : p.isVst
        ? `${p.badge || "vst"} ${p.library || ""} ${p.ready ? "直出 instant" : "nki nkm nksn"}`
        : p.isPercussion
        ? `drum perc 128 p${p.program}`
        : `b${p.bank}:p${p.program} b${p.bank} p${p.program} ${p.program}`;
      const hay = `${p.cnName || ""} ${p.name || ""} ${p.group || ""} ${p.library || ""} ${code}`.toLowerCase();
      return tokens.every((tk) => hay.includes(tk));
    });

    filteredStagePresets = matched;
    if (stageInstCount) {
      stageInstCount.textContent = tokens.length
        ? `${matched.length} / ${activeSfPresets.length}`
        : `${activeSfPresets.length} 音色`;
    }

    stageInstList.innerHTML = "";
    if (stageNoticeText) {
      const nEl = document.createElement("div");
      nEl.className = "inst-popover__notice";
      nEl.textContent = stageNoticeText;
      stageInstList.appendChild(nEl);
    }
    if (!matched.length) {
      if (activeSfPresets.length || !stageNoticeText) {
        const empty = document.createElement("div");
        empty.className = "inst-popover__empty";
        empty.textContent = `当前音库中未找到匹配「${query}」的乐器`;
        stageInstList.appendChild(empty);
      }
      focusedStageIdx = -1;
      return;
    }

    const groupOrder = [];
    const groupMap = new Map();
    for (const item of matched) {
      const g = item.group || "全部乐器";
      if (!groupMap.has(g)) {
        groupMap.set(g, []);
        groupOrder.push(g);
      }
      groupMap.get(g).push(item);
    }

    let flatIdx = 0;
    for (const gName of groupOrder) {
      const items = groupMap.get(gName);
      const gh = document.createElement("div");
      gh.className = `inst-popover__group${gName.includes("FL Studio") ? " is-fl" : ""}${gName.includes("即刻直出") || gName.includes("Ample") ? " is-vst" : ""}`;
      gh.textContent = `${gName} (${items.length})`;
      stageInstList.appendChild(gh);

      for (const item of items) {
        const myIdx = flatIdx++;
        const isActive = item.value === selectedStagePresetValue;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `inst-popover__item${isActive ? " is-active" : ""}${myIdx === focusedStageIdx ? " is-focused" : ""}`;
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
        btn.dataset.idx = String(myIdx);

        const codeText = item.cloud ? (item.isPercussion ? "打击乐" : "云端")
          : item.isVst
          ? item.badge || (item.ready ? "直出" : "VST")
          : item.isPercussion
          ? `DRUM:${String(item.program).padStart(2, "0")}`
          : item.bank > 0
          ? `B${item.bank}:P${String(item.program).padStart(2, "0")}`
          : `P${String(item.program).padStart(3, "0")}`;

        const main = document.createElement("div");
        main.className = "inst-popover__item-main";
        const nameEl = document.createElement("span");
        nameEl.className = "inst-popover__item-name";
        nameEl.textContent = item.cnName || item.name;
        main.appendChild(nameEl);
        if (item.cnName && item.name && item.cnName !== item.name) {
          const subEl = document.createElement("span");
          subEl.className = "inst-popover__item-sub";
          subEl.textContent = item.name;
          main.appendChild(subEl);
        }

        const codeEl = document.createElement("span");
        codeEl.className = `inst-popover__item-code${item.isVst && item.ready ? " is-ready" : ""}`;
        codeEl.textContent = codeText;

        btn.appendChild(main);
        btn.appendChild(codeEl);
        btn.addEventListener("click", () => selectStagePreset(item, { close: true }));
        stageInstList.appendChild(btn);
      }
    }

    // Kontakt 8 直出模式下，底部提供独立窗口采集入口（所有列表中选项均 100% 实测必发声，无静默假项）
    if (activeBankUrl === "vst:kontakt8") {
      const foot = document.createElement("button");
      foot.type = "button";
      foot.className = "inst-popover__capture-btn";
      foot.textContent = activeVstUnlinkedCount
        ? `+ 打开 Kontakt 8 窗口采集更多音色（本机另有 ${activeVstUnlinkedCount} 个待采集）`
        : "+ 打开 Kontakt 8 窗口自定义叠加/采集新音色";
      foot.addEventListener("click", async () => {
        stageNoticeText = "正在独立打开本机 Kontakt 8 窗口（不中断当前播谱发声）：请双击任意音色后关闭窗口即可自动加入上方直出列表！";
        renderStageInstList(stageInstSearch ? stageInstSearch.value : "");
        try {
          const res = await openVstEditor({ pluginId: "kontakt8" });
          if (res?.status) renderVstHostPanel(res.status);
          startVstEditorPolling();
        } catch (err) {
          stageNoticeText = `打开 Kontakt 8 窗口失败：${err.message}`;
          renderStageInstList(stageInstSearch ? stageInstSearch.value : "");
        }
      });
      stageInstList.appendChild(foot);
    }
  }

  function openStageInstPopover() {
    if (!stageInstPopover || !stageInstWrap) return;
    audio.resume();
    stageInstPopover.hidden = false;
    stageInstWrap.classList.add("is-open");
    if (stageInstBtn) stageInstBtn.setAttribute("aria-expanded", "true");
    focusedStageIdx = -1;
    renderStageInstList(stageInstSearch ? stageInstSearch.value : "");
    const activeEl = stageInstList?.querySelector(".inst-popover__item.is-active");
    if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
    if (stageInstSearch) {
      stageInstSearch.focus();
      stageInstSearch.select();
    }
  }

  function closeStageInstPopover() {
    if (!stageInstPopover || !stageInstWrap) return;
    stageInstPopover.hidden = true;
    stageInstWrap.classList.remove("is-open");
    if (stageInstBtn) stageInstBtn.setAttribute("aria-expanded", "false");
  }

  async function refreshSoundFontPresets(sfUrl = "", { restoreVst = false } = {}) {
    const version = ++catalogVersion;
    const bankChanged = activeBankUrl !== String(sfUrl || "");
    if (bankChanged) {
      stageSelectionVersion++;
      audio.cancelVstSelection();
      activeSfPresets = [];
      stageNoticeText = "正在读取音色目录…";
      renderStageInstList(stageInstSearch?.value);
    }
    activeBankUrl = String(sfUrl || "");
    const data = await getSoundFontPresets(activeBankUrl);
    if (version !== catalogVersion) return;
    if (activeBankUrl.startsWith("cloud:")) {
      activeSfPresets = data?.presets || [];
      activeSfTitle = data?.soundfont?.name || "云端演奏";
      if (stageInstSfName) stageInstSfName.textContent = activeSfTitle;
      if (activeSfPresets.length) await selectStagePreset(activeSfPresets[0],{ close:false });
      else {
        audio.leaveCloud();
        stageNoticeText = $("soundfontHint").textContent = "云端目录暂不可用，请重新选择音库。";
        updateStageInstTrigger(null,"云端目录暂不可用");
        renderStageInstList();
      }
      return;
    }
    if (bankChanged || !activeSfPresets.length) stageNoticeText = "";
    if (data && Array.isArray(data.presets) && data.presets.length > 0) {
      activeSfPresets = data.presets;
      activeSfTitle = data.soundfont?.shortName || data.soundfont?.name || "内置 WebAudio 合成器";
      activeVstUnlinkedCount = Number(data.unlinkedLibraryCount || 0);
    } else if (activeBankUrl.startsWith("vst:")) {
      activeSfPresets = [];
      activeSfTitle = data?.soundfont?.shortName || data?.soundfont?.name || "VST3";
      activeVstUnlinkedCount = 0;
      stageNoticeText = "没有可用的音色，请按 S 打开音库重新选择。";
    } else {
      activeSfPresets = buildFallbackPresets();
      activeSfTitle = activeBankUrl ? "本地 SoundFont 音库" : "内置 WebAudio 合成器";
      activeVstUnlinkedCount = 0;
    }
    if (stageInstSfName) stageInstSfName.textContent = activeSfTitle;
    if (!activeBankUrl.startsWith("vst:")) gmPresets = activeSfPresets;
    // 浏览目录不会激活第一项。只在启动时恢复曾经加载成功、且仍在目录中的具体预设。
    const multi = audio.parts.size > 1;
    if (multi) syncStageInstrumentToPart(audio.parts.get(audio.ensembleTarget)?.slug);
    if (!multi && activeBankUrl.startsWith("vst:")) {
      const saved = activeSfPresets.find(p => p.isVst && p.ready && p.value === audio.vstPresetId);
      const current = audio.isVstActive() && saved;
      selectedStagePresetValue = current ? saved.value : "";
      if (current) updateStageInstTrigger(saved);
      else updateStageInstTrigger(null, `选择 ${activeSfTitle} 音色`);
      renderStageInstList(stageInstSearch?.value);
      renderMixerRows();
      if (restoreVst && saved && !current) await selectStagePreset(saved, { close: false });
      return;
    }
    const chosen = multi ? null : findPresetBySelection(activeSfPresets, selectedStagePresetValue);
    if (chosen) {
      selectedStagePresetValue = chosen.value;
      updateStageInstTrigger(chosen);
      if (!chosen.isVst) {
        audio.keyboardBank = chosen.isPercussion ? 0 : chosen.bank;
        audio.keyboardProgram = chosen.program;
        audio.keyboardIsPercussion = Boolean(chosen.isPercussion);
        audio._syncSynthPrograms();
      }
    }
    renderStageInstList(stageInstSearch ? stageInstSearch.value : "");
    renderMixerRows();
  }

  function syncStageInstrumentToPart(partSlug = null) {
    if (activeBankUrl.startsWith("cloud:")) return;
    if (audio.parts.size <= 1 && activeBankUrl.startsWith("vst:")) return;
    const parts = currentMeta?.parts || [];
    const targetPart =
      (partSlug ? parts.find((p) => p.slug === partSlug) : null) ||
      parts[0] ||
      null;
    if (!targetPart) return;
    if (ensemble.has(targetPart.id)) {
      selectedStagePresetValue = ensemble.routes.get(targetPart.id);
      updateStageInstTrigger(null, ensemble.names.get(targetPart.id));
      if (stageInstPopover && !stageInstPopover.hidden) renderStageInstList(stageInstSearch?.value);
      return;
    }
    if (!activeSfPresets.length) return;
    const part = audio.parts.get(targetPart.id);
    const prog = Number(part?.program ?? targetPart.gmProgram ?? 0);
    const val = targetPart.isPercussion ? `perc:${prog}` : `sf:${part?.bank ?? 0}:${prog}`;
    const matched = findPresetBySelection(gmPresets.length ? gmPresets : buildFallbackPresets(), val);
    if (matched) {
      selectedStagePresetValue = matched.value;
      updateStageInstTrigger(matched);
      audio.keyboardBank = matched.isPercussion ? 0 : matched.bank;
      audio.keyboardProgram = matched.program;
      audio.keyboardIsPercussion = Boolean(matched.isPercussion);
      audio._syncSynthPrograms();
      if (stageInstPopover && !stageInstPopover.hidden) renderStageInstList(stageInstSearch?.value);
    }
  }

  async function applyFlProjectMatch() {
    const prefSf = currentMeta?.preferredSoundFont;
    if (!prefSf) return;
    const hint = $("soundfontHint");
    if (hint) hint.textContent = "正在加载 FL 工程原配音库（Kontakt 8 多采样 + DirectWave + 实录管弦）…";
    audio.configureParts(currentMeta.parts || [], currentMeta.id);
    await audio.useSoundFont(prefSf);
    const sel = $("soundfontSelect");
    if (sel) sel.value = prefSf;
    await refreshSoundFontPresets(prefSf);
    syncStageInstrumentToPart(currentPartSlug);
    renderMixerRows();
    if (hint) {
      hint.textContent = `已匹配 FL 工程「${currentMeta.flProject || "Moonlight"}」全部 ${(currentMeta.parts || []).length} 个声部的原配音色（Kontakt 8 + DirectWave + 实录管弦）。`;
    }
  }

  function populateStageInstruments() {
    if (!activeSfPresets.length) {
      activeSfPresets = buildFallbackPresets();
      updateStageInstTrigger(activeSfPresets[0]);
      renderStageInstList("");
    }
  }

  if (stageInstBtn && stageInstPopover) {
    populateStageInstruments();
    stageInstBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (stageInstPopover.hidden) openStageInstPopover();
      else closeStageInstPopover();
    });
    stageInstPopover.addEventListener("click", (e) => e.stopPropagation());
    document.addEventListener("click", (e) => {
      if (!stageInstPopover.hidden && stageInstWrap && !stageInstWrap.contains(e.target)) {
        closeStageInstPopover();
      }
    });
    if (stageInstSearch) {
      stageInstSearch.addEventListener("input", () => {
        focusedStageIdx = -1;
        renderStageInstList(stageInstSearch.value);
      });
      stageInstSearch.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          closeStageInstPopover();
          stageInstBtn.focus();
          return;
        }
        if (e.key === "ArrowDown" && filteredStagePresets.length) {
          e.preventDefault();
          focusedStageIdx = (focusedStageIdx + 1) % filteredStagePresets.length;
          renderStageInstList(stageInstSearch.value);
          stageInstList?.querySelector(`[data-idx="${focusedStageIdx}"]`)?.scrollIntoView({ block: "nearest" });
          return;
        }
        if (e.key === "ArrowUp" && filteredStagePresets.length) {
          e.preventDefault();
          focusedStageIdx = (focusedStageIdx - 1 + filteredStagePresets.length) % filteredStagePresets.length;
          renderStageInstList(stageInstSearch.value);
          stageInstList?.querySelector(`[data-idx="${focusedStageIdx}"]`)?.scrollIntoView({ block: "nearest" });
          return;
        }
        if (e.key === "Enter" && filteredStagePresets.length) {
          e.preventDefault();
          const target = filteredStagePresets[focusedStageIdx >= 0 ? focusedStageIdx : 0];
          if (target) selectStagePreset(target, { close: true });
        }
      });
    }
  }

  // 暂停状态下点击「延音踏板」图标或文字，可手动踩下/松开实时键盘延音踏板
  let manualLivePedal = false;
  const pedalTargets = statusEl.querySelectorAll(".pedal, .status__label--pedal");
  pedalTargets.forEach((el) => {
    el.style.cursor = "pointer";
    el.dataset.hint = "暂停时点击可手动切换实时演奏延音踏板";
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
    scoreNavigation.updateRange();
    if (snap.playing) manualLivePedal = false;
    const isEmpty = Boolean(currentMeta?.isEmpty);
    statusEl.classList.toggle("is-pedal", snap.playing ? Boolean(snap.pedal) : Boolean(snap.pedal || manualLivePedal));
    $("sectionName").textContent = isEmpty ? "—" : snap.section || "前奏";
    $("measureNow").textContent = isEmpty ? "00" : String(snap.measureNo).padStart(2, "0");
    $("timeNow").textContent = isEmpty ? "0:00" : fmtTime(snap.t);
    const pctStr = isEmpty ? "0%" : `${(snap.progress * 100).toFixed(3)}%`;
    $("trackFill").style.width = pctStr;
    $("knob").style.left = pctStr;
    $("rateLabel").textContent = `${snap.rate.toFixed(2)}×`;
    setPlayIcon(snap.playing);
    syncVolumeUI();
    document.querySelector('[data-act="loop"]').classList.toggle("is-active", snap.loop);
    for (const tick of tickEls) tick.el.classList.toggle("is-passed", !isEmpty && snap.t >= tick.t);
  }

  // ---------- 沉浸式悬浮控件自动显隐 ----------
  const ambient = $("ambient");
  const scrim = $("scrim");
  const drawers = new Map();
  const drawerKeys = new Map();
  for (const button of ambient.querySelectorAll(".ambient__panels [aria-controls]")) {
    const name = button.dataset.act;
    const panel = $(button.getAttribute("aria-controls"));
    drawers.set(name, { button, panel });
    drawerKeys.set("Key" + button.getAttribute("aria-keyshortcuts"), name);
    panel.querySelector("[data-close]").addEventListener("click", closeDrawers);
  }
  let activeDrawer = null;
  let drawerVersion = 0;
  let hideTimer = null;
  function reveal(ms = 2500) {
    ambient.classList.add("is-shown");
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!volumeDragging && !activeDrawer) ambient.classList.remove("is-shown");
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
    if (drawers.has(name)) {
      if (activeDrawer === name) closeDrawers();
      else openDrawer(name);
      return;
    }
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
    if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === "Escape") {
      if (pendingDeleteId) {
        pendingDeleteId = null;
        renderScoreList(currentLibrary);
      } else if (!stageInstPopover.hidden) {
        closeStageInstPopover();
        stageInstBtn.focus();
      } else {
        closeDrawers();
      }
      return;
    }
    const tag = ((e.target && e.target.tagName) || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable) return;
    if (drawerKeys.has(e.code)) {
      if (!e.repeat) act(drawerKeys.get(e.code));
      return;
    }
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

  // ---------- 分谱、音库、曲库分别打开，保留各自的滚动位置 ----------
  function setDrawer(name) {
    const previous = drawers.get(activeDrawer);
    activeDrawer = name;
    drawerVersion++;
    if (pendingDeleteId) {
      pendingDeleteId = null;
      renderScoreList(currentLibrary);
    }
    if (name) closeStageInstPopover();
    $("stage").inert = Boolean(name);
    ambient.classList.toggle("is-docked", Boolean(name));
    scrim.classList.toggle("is-open", Boolean(name));
    reveal();
    for (const [id, { button, panel }] of drawers) {
      const open = id === name;
      button.setAttribute("aria-expanded", String(open));
      panel.classList.toggle("is-open", open);
      panel.inert = !open;
      panel.setAttribute("aria-hidden", String(!open));
    }
    if (name) drawers.get(name).panel.focus({ preventScroll: true });
    else previous?.button.focus({ preventScroll: true });
  }

  function openDrawer(name = "mix") {
    if (!drawers.has(name) || name === activeDrawer) return;
    setDrawer(name);
    const version = drawerVersion;
    // 只加载当前面板所需的数据。切换后，较慢的音源扫描不能覆盖新面板。
    const renderIfCurrent = (render) => (data) => {
      if (version === drawerVersion) render(data);
    };
    if (name === "library") {
      getScoreLibrary().then(renderIfCurrent(renderScoreList));
    } else if (name === "sound") {
      getSoundFonts().then(renderIfCurrent(renderSoundFontPanel));
      if (!webEdition) {
        getVstStatus().then(renderIfCurrent(renderVstHostPanel));
        getFlStudioStatus().then(renderIfCurrent(renderFlBridgePanel));
      }
    } else {
      renderMixerRows();
      if (audio.parts.size > 1) hydratePartPresets(version);
    }
  }

  function closeDrawers() {
    if (activeDrawer) setDrawer(null);
  }

  scrim.addEventListener("click", closeDrawers);
  $("btnBrowsePresets").addEventListener("click", (e) => {
    e.stopPropagation();
    closeDrawers();
    openStageInstPopover();
  });

  async function hydratePartPresets(version) {
    const [instruments, status] = await Promise.all([
      gmCatalog.length ? gmCatalog : getInstruments(),
      getVstStatus(),
    ]);
    if (version !== drawerVersion) return;
    const catalogs = await Promise.all((status?.banks || []).map((b) => getSoundFontPresets(b.id)));
    if (version !== drawerVersion) return;
    gmCatalog = instruments;
    partVstPresets = catalogs.flatMap((cat) => cat?.presets || []);
    renderMixerRows();
  }

  let lastVstStatus = null;

  function renderVstHostPanel(status) {
    lastVstStatus = status || lastVstStatus;
    const dot = $("vstHostDot");
    const title = $("vstHostTitle");
    const sub = $("vstHostSub");
    const hint = $("vstHostHint");
    const btnUseK8 = $("btnUseKontakt8");
    const btnEd = $("btnOpenKontaktEditor");
    if (!dot || !title || !sub) return;

    const s = lastVstStatus;
    const installedPlugins = (s?.plugins || []).filter((p) => p.installed);
    const hasK8 = installedPlugins.some((p) => p.id === "kontakt8");

    if (installedPlugins.length) {
      dot.classList.toggle("is-ok", Boolean(s.running || hasK8));
      dot.classList.toggle("is-bad", false);
      title.textContent = s.running && s.activePresetName
        ? `本机 VST3 运行中 · ${s.activePresetName}`
        : "本机 VST3 / Kontakt 8 已就绪（免开 FL）";
      const bits = [
        hasK8
          ? `Kontakt 8 (${s.kontaktInstantCount || 0} 套即刻直出${s.kontaktLibraryCount ? ` · 另有 ${s.kontaktLibraryCount} 待采集` : " · 全库就绪"})`
          : "",
        ...(s.banks || [])
          .filter((b) => b.pluginId !== "kontakt8")
          .map((b) => `${b.shortName} (${b.presetCount}套)`),
        s.outputDevice ? `输出：${s.outputDevice}` : "",
      ].filter(Boolean);
      sub.textContent = bits.join(" · ");
      if (btnUseK8) {
        btnUseK8.disabled = !hasK8;
        btnUseK8.textContent = audio.vstBankId === "vst:kontakt8" ? "正在使用 Kontakt 8" : "切换到 Kontakt 8";
      }
      if (btnEd) btnEd.disabled = !hasK8;
    } else {
      dot.classList.remove("is-ok");
      dot.classList.add("is-bad");
      title.textContent = "未检测到本机 VST3 音源";
      sub.textContent = "未在 C:\\Program Files\\Common Files\\VST3 中找到 Kontakt 8 / Ample";
      if (btnUseK8) btnUseK8.disabled = true;
      if (btnEd) btnEd.disabled = true;
    }

    if (hint && s?.loadingMessage) {
      hint.textContent = s.loadingMessage;
    }
  }

  $("btnUseKontakt8")?.addEventListener("click", async () => {
    const sel = $("soundfontSelect");
    if (sel) {
      sel.value = "vst:kontakt8";
      sel.dispatchEvent(new Event("change"));
    }
  });

  $("btnOpenKontaktEditor")?.addEventListener("click", async () => {
    const btn = $("btnOpenKontaktEditor");
    const hint = $("vstHostHint");
    btn.disabled = true;
    if (hint) {
      hint.textContent = "正在免开 FL Studio 唤醒本机 Kontakt 8 窗口（首次约 25 秒）…选好任意音色后关闭窗口即可自动收藏为永久直出音色！";
    }
    try {
      const res = await openVstEditor({ pluginId: "kontakt8" });
      if (res?.status) renderVstHostPanel(res.status);
      if (hint) {
        hint.textContent =
          res?.message ||
          "已独立弹出 Kontakt 8 插件窗口（不影响当前播谱与试音）：请在里面加载任意音色后关闭窗口，系统将自动收藏为永久「直出」音色！";
      }
      startVstEditorPolling();
    } catch (err) {
      if (hint) hint.textContent = `打开失败：${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });

  $("btnTestVstAudio")?.addEventListener("click", async () => {
    const btn = $("btnTestVstAudio");
    const hint = $("vstHostHint");
    btn.disabled = true;
    if (hint) hint.textContent = "正在通过本机 VST3 音源试音…";
    try {
      const res = await testVstNote({ midi: 60, vel: 108, chord: true });
      if (res?.status) renderVstHostPanel(res.status);
      if (hint) {
        hint.textContent =
          res.peak > 0.002
            ? `试音成功！实时输出电平 peak=${res.peak}（免开 FL Studio，已从本机扬声器直出）。`
            : `已发送试音音符（peak=${res.peak}），请确认 Kontakt 8 中已载入音色且系统音量未静音。`;
      }
    } catch (err) {
      if (hint) hint.textContent = `试音失败：${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });

  let lastFlStatus = null;
  $("flMidiControls").open = audio.midiEnabled;

  function renderFlBridgePanel(status) {
    lastFlStatus = status || lastFlStatus;
    const dot = $("flBridgeDot");
    const title = $("flBridgeTitle");
    const sub = $("flBridgeSub");
    const hint = $("flMidiSetupHint");
    const btnSync = $("btnSyncFlSoundfont");
    const btnOpen = $("btnOpenInFlStudio");
    const midiToggle = $("flMidiToggle");
    const muteLocalToggle = $("flMidiMuteLocal");

    if (!dot || !title || !sub) return;

    const s = lastFlStatus;
    if (s && s.detected) {
      dot.classList.toggle("is-ok", Boolean(s.builtSoundFont || s.loopMidiRunning));
      dot.classList.toggle("is-bad", false);
      title.textContent = s.flStudioRunning
        ? "FL Studio 2026（运行中）"
        : "FL Studio 2026 已就绪";
      const bits = [
        `${s.directWaveCount || 0} DirectWave`,
        s.nativeSoundFonts?.length ? `${s.nativeSoundFonts.length} SF2` : "",
        s.vst3Plugins?.length ? s.vst3Plugins.slice(0, 3).join("/") : "",
        s.loopMidiRunning ? "loopMIDI 运行中" : "loopMIDI 未运行",
      ].filter(Boolean);
      sub.textContent = bits.join(" · ");
      if (btnSync) {
        btnSync.disabled = Boolean(s.syncing);
        btnSync.textContent = s.syncing
          ? "正在编译同步…"
          : s.builtSoundFont
          ? "刷新 FL 音库"
          : "一键同步 FL 音库";
      }
      if (btnOpen) btnOpen.disabled = !s.hasFlExe;
      const btnLaunch = $("btnLaunchFlStudio");
      if (btnLaunch) {
        btnLaunch.disabled = !s.hasFlExe;
        btnLaunch.textContent = s.flStudioRunning ? "FL 运行中" : "启动 FL Studio";
      }
    } else {
      dot.classList.remove("is-ok");
      dot.classList.add("is-bad");
      title.textContent = "未检测到本机 FL Studio";
      sub.textContent = "可通过环境变量 FL_STUDIO_DIR 指定路径，或仍使用 Web MIDI 输出";
      if (btnSync) btnSync.disabled = true;
      if (btnOpen) btnOpen.disabled = true;
      const btnLaunch = $("btnLaunchFlStudio");
      if (btnLaunch) btnLaunch.disabled = true;
    }

    if (midiToggle) midiToggle.checked = Boolean(audio.midiEnabled);
    if (muteLocalToggle) muteLocalToggle.checked = Boolean(audio.midiMuteLocal);
    renderMidiOutputsUi(audio.getMidiStatus());

    if (hint && s?.midiSetupHint) {
      hint.textContent = s.builtSoundFont
        ? `离线直出已就绪（${s.builtSoundFont.sizeLabel}）。${s.midiSetupHint}`
        : s.midiSetupHint;
    }
  }

  function renderMidiOutputsUi(midiState) {
    const sel = $("flMidiOutputSelect");
    const hint = $("flBridgeHint");
    const midiToggle = $("flMidiToggle");
    if (!sel) return;

    const outputs = midiState?.outputs || [];
    sel.innerHTML = "";
    if (!midiState?.supported) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "当前浏览器不支持 Web MIDI";
      sel.appendChild(opt);
      sel.disabled = true;
      return;
    }

    sel.disabled = false;
    if (!outputs.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = midiState.ready ? "未发现 MIDI 端口（请启动 loopMIDI）" : "点击刷新或勾选直连以扫描端口";
      sel.appendChild(opt);
    } else {
      for (const port of outputs) {
        const opt = document.createElement("option");
        opt.value = port.id;
        opt.textContent = port.name || port.id;
        sel.appendChild(opt);
      }
      if (midiState.selectedId) {
        sel.value = midiState.selectedId;
      }
    }

    if (midiToggle) midiToggle.checked = Boolean(midiState?.enabled);
    if (hint && midiState?.active) {
      hint.textContent = `实时 MIDI 已直连「${midiState.selectedName}」— 播谱或弹 88 键将直接触发 FL Studio 通道发声。`;
    }
  }

  audio.onMidiStateChange = (midiState) => {
    renderMidiOutputsUi(midiState);
  };

  $("btnSyncFlSoundfont")?.addEventListener("click", async () => {
    const btn = $("btnSyncFlSoundfont");
    const hint = $("flBridgeHint");
    btn.disabled = true;
    btn.textContent = "编译中（~12s）…";
    if (hint) hint.textContent = "正在提取 FL Studio 2026 校准 DirectWave 乐器与 STR_Ensemble 并合成 SF3…";
    try {
      const res = await syncFlStudioSoundFont();
      if (res.soundfonts) renderSoundFontPanel(res.soundfonts);
      if (res.status) renderFlBridgePanel(res.status);
      const flUrl = res.status?.builtSoundFont?.url;
      if (flUrl) {
        await audio.useSoundFont(flUrl);
        const sel = $("soundfontSelect");
        if (sel) sel.value = flUrl;
        await refreshSoundFontPresets(flUrl);
      }
      if (hint) {
        const cnt = res.summary?.flInstrumentCount ?? 26;
        const mb = res.summary?.sizeMB ?? res.status?.builtSoundFont?.sizeLabel ?? "";
        hint.textContent = `同步完成！已载入 FL Studio ${cnt} 套原厂乐器（${mb} MB），免开 FL 即可直接演奏。`;
      }
    } catch (err) {
      if (hint) hint.textContent = `同步失败：${err.message}`;
    } finally {
      btn.disabled = false;
      btn.textContent = "刷新 FL 音库";
    }
  });

  $("btnLaunchFlStudio")?.addEventListener("click", async () => {
    const btn = $("btnLaunchFlStudio");
    const hint = $("flBridgeHint");
    btn.disabled = true;
    try {
      const res = await launchFlStudio();
      if (res.status) renderFlBridgePanel(res.status);
      if (hint) {
        hint.textContent = res.alreadyRunning
          ? "FL Studio 2026 已在运行：请在 Options → MIDI Settings → Input 中确认已启用 loopMIDI Port，并选中通道机架里的乐器通道。"
          : "已启动 FL Studio 2026！待窗口就绪后在 Options → MIDI Settings → Input 启用 loopMIDI Port 即可实时发声。";
      }
    } catch (err) {
      if (hint) hint.textContent = `启动失败：${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });

  $("btnOpenInFlStudio")?.addEventListener("click", async () => {
    const hint = $("flBridgeHint");
    if (!currentMeta?.id || currentMeta.isEmpty) {
      if (hint) hint.textContent = "当前没有可发送到 FL Studio 的曲目。";
      return;
    }
    try {
      await openScoreInFlStudio(currentMeta.id);
      if (hint) hint.textContent = `已调用 FL Studio 2026 打开「${currentMeta.title}」的回放 MIDI。`;
    } catch (err) {
      if (hint) hint.textContent = `打开失败：${err.message}`;
    }
  });

  $("flMidiToggle")?.addEventListener("change", async (e) => {
    const enabled = Boolean(e.target.checked);
    const hint = $("flBridgeHint");
    const muteBox = $("flMidiMuteLocal");
    const [state, freshFl] = await Promise.all([
      audio.setMidiBridgeEnabled(enabled),
      getFlStudioStatus(),
    ]);
    if (freshFl) renderFlBridgePanel(freshFl);
    renderMidiOutputsUi(state);

    if (!enabled) {
      if (hint) hint.textContent = "已关闭实时 MIDI 直连，使用上方所选音库由浏览器本地发声。";
      return;
    }
    if (!state.outputs?.length) {
      if (hint) hint.textContent = state.error || "未检测到 MIDI 输出端口，请确认 loopMIDI 正在运行并允许浏览器 MIDI 权限。";
      return;
    }
    if (freshFl && !freshFl.flStudioRunning) {
      // FL Studio 未运行时自动取消「静音浏览器本地音色」，避免勾选后突然无声！
      audio.setMidiMuteLocal(false);
      if (muteBox) muteBox.checked = false;
      if (hint) {
        hint.textContent =
          `检测到本机 FL Studio 未运行，已自动保留浏览器本地发声防止无声！若要由 FL Studio 发声，请先点「启动 FL Studio」并在 Options → MIDI Settings → Input 启用「${state.selectedName}」，再勾选静音本地。`;
      }
      return;
    }
    if (freshFl && freshFl.flStudioRunning && !freshFl.loopMidiRegisteredInFl) {
      if (hint) {
        hint.textContent =
          `FL Studio 已运行，但尚未在 MIDI Settings 中启用「${state.selectedName}」：请在 FL → Options → MIDI Settings → Input 中选中并勾选 Enable，并选中通道机架里的乐器通道。`;
      }
    }
  });

  $("flMidiOutputSelect")?.addEventListener("change", (e) => {
    const state = audio.setMidiOutput(e.target.value);
    renderMidiOutputsUi(state);
  });

  $("flMidiMuteLocal")?.addEventListener("change", (e) => {
    audio.setMidiMuteLocal(Boolean(e.target.checked));
  });

  $("btnRefreshMidi")?.addEventListener("click", async () => {
    const hint = $("flBridgeHint");
    const state = await audio.initMidiAccess();
    renderMidiOutputsUi(state);
    if (hint) {
      hint.textContent = state.error
        ? `MIDI 扫描提示：${state.error}`
        : state.outputs?.length
        ? `已发现 ${state.outputs.length} 个 MIDI 输出端口（当前：${state.selectedName}）。`
        : "未检测到 loopMIDI 虚拟端口：请在右下角托盘打开 loopMIDI，点击左下角「+」新建端口后再点「刷新端口」。";
    }
  });

  $("btnTestMidi")?.addEventListener("click", async () => {
    const hint = $("flBridgeHint");
    try {
      const res = await audio.testMidiOutput();
      renderMidiOutputsUi(audio.getMidiStatus());
      if (hint) hint.textContent = `已向「${res.portName}」发送 C 大调测试琶音（C4-E4-G4-C5），请确认 FL Studio 发声。`;
    } catch (err) {
      if (hint) hint.textContent = `测试失败：${err.message}`;
    }
  });

  function renderSoundFontPanel(data) {
    const sel = $("soundfontSelect");
    sel.disabled = false;
    const hint = $("soundfontHint");
    const catWrap = $("soundfontCatalog");
    const installed = (data && data.installed) || [];
    const vstBanks = (data && data.vstBanks) || [];
    const catalog = (data && data.catalog) || [];

    sel.innerHTML = "";
    if (data?.cloudBanks?.length) {
      const group = document.createElement("optgroup");
      group.label = "云端演奏";
      for (const bank of data.cloudBanks) {
        group.appendChild(new Option(`${bank.name} · ${bank.sizeLabel}`,bank.url));
      }
      sel.appendChild(group);
    }
    if (vstBanks.length) {
      const vg = document.createElement("optgroup");
      vg.label = "本机外接 VST3 音源（免开 FL Studio 直出）";
      for (const vb of vstBanks) {
        const opt = document.createElement("option");
        opt.value = vb.url || vb.id;
        opt.textContent = `${vb.name}${vb.sizeLabel ? ` · ${vb.sizeLabel}` : ""}`;
        vg.appendChild(opt);
      }
      sel.appendChild(vg);
    }

    const sg = document.createElement("optgroup");
    sg.label = webEdition ? "网页音库" : "本地 SoundFont 音色库";
    for (const sf of installed) {
      const opt = document.createElement("option");
      opt.value = sf.url || "";
      opt.textContent = `${sf.name} · ${sf.sizeLabel || ""}`.trim();
      sg.appendChild(opt);
    }
    const synthOpt = document.createElement("option");
    synthOpt.value = "";
    synthOpt.textContent = "内置 WebAudio 合成器";
    sg.appendChild(synthOpt);
    sel.appendChild(sg);

    const activeUrl = activeBankUrl || audio.soundFontUrl || "";
    sel.value = activeUrl;

    if (activeUrl.startsWith("cloud:")) {
      hint.textContent = stageNoticeText || "键盘和曲谱均由服务器演奏。点击「选择音色」搜索或切换预设。";
    } else if (audio.parts.size > 1) {
      hint.textContent = "在「分谱」中点乐器名选定声部，再点「选择音色」分配预设。";
    } else if (audio.isVstActive()) {
      hint.textContent = "本机 VST3 已就绪，点击「选择音色」可以搜索和切换预设。";
    } else if (audio.mode === "soundfont") {
      hint.textContent = `SpessaSynth AudioWorklet 已就绪（实时采样 + 真实 CC64 延音踏板）。`;
    } else if (webEdition) {
      hint.textContent = installed.length
        ? "首次播放时加载音库。点击「选择音色」可切换乐器。"
        : "当前使用内置 WebAudio 合成器。";
    } else if (installed.length || vstBanks.length) {
      hint.textContent = `可用音库 · ${vstBanks.length} 套 VST3 音源 · ${installed.length} 个 SoundFont`;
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
    stageNoticeText = "";
    if (url?.startsWith("cloud:")) {
      hint.textContent = "正在读取云端音色目录…";
      await refreshSoundFontPresets(url);
      return;
    }
    if (!url) {
      await audio.useSoundFont(null);
      await refreshSoundFontPresets("");
      hint.textContent = "已切换为内置 WebAudio 合成器。";
      return;
    }
    if (String(url).startsWith("vst:")) {
      hint.textContent = "正在载入本机 VST3 音色目录…";
      await refreshSoundFontPresets(url);
      if (activeBankUrl !== url) return;
      hint.textContent = audio.parts.size > 1
        ? "点击「选择音色」后，仅替换当前选中声部的预设。"
        : "点击「选择音色」搜索预设。加载期间可继续用本地音色播放。";
      const st = await getVstStatus();
      if (st) renderVstHostPanel(st);
      return;
    }
    hint.textContent = "正在加载 SoundFont 到 SpessaSynth AudioWorklet…";
    const [ok] = await Promise.all([
      audio.useSoundFont(url),
      refreshSoundFontPresets(url),
    ]);
    hint.textContent = ok
      ? "音库已就绪，点击「选择音色」切换乐器。"
      : "音库将在首次播放时激活，可先点击「选择音色」切换乐器。";
  });

  const ICON_TRASH =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.6 4.2h10.8M5.8 4.2V2.8c0-.4.3-.8.8-.8h2.8c.5 0 .8.4.8.8v1.4M4.1 4.2l.6 8.8c0 .6.5 1 1.1 1h4.4c.6 0 1.1-.4 1.1-1l.6-8.8M6.7 7v4.4M9.3 7v4.4"/></svg>';

  async function handleDeleteScore(sc, index) {
    if (deletingScoreId) return;
    const hint = $("uploadHint");
    deletingScoreId = sc.id;
    renderScoreList(currentLibrary);
    try {
      const res = await deleteScore(sc.id);
      const fresh = await getScoreLibrary();
      pendingDeleteId = null;
      deletingScoreId = null;

      if (sc.id === currentMeta.id) {
        const nextScore = fresh.scores[Math.min(index, fresh.scores.length - 1)] || null;
        await onLoadScore(nextScore ? nextScore.id : null, null);
      }

      renderScoreList(fresh);
      if (hint) {
        hint.textContent = res.isPreset
          ? `已从曲库移除「${sc.title || sc.id}」。`
          : `已永久删除「${sc.title || sc.id}」。`;
      }
    } catch (err) {
      deletingScoreId = null;
      renderScoreList(currentLibrary);
      if (hint) hint.textContent = `删除失败：${err.message}`;
    }
  }

  function renderScoreList(libraryOrScores) {
    const list = $("scoreList");
    if (!list) return;
    if (Array.isArray(libraryOrScores)) {
      currentLibrary = { ...currentLibrary, scores: libraryOrScores };
    } else if (libraryOrScores && Array.isArray(libraryOrScores.scores)) {
      currentLibrary = libraryOrScores;
    }
    const scores = currentLibrary.scores || [];
    $("scoreCount").textContent = `全部曲目 · ${scores.length} 首`;
    list.innerHTML = "";

    if (scores.length === 0) {
      const emptyEl = document.createElement("div");
      emptyEl.className = "score-list__empty";
      emptyEl.textContent = "暂无曲目，点击「导入乐谱」添加第一首曲子。";
      list.appendChild(emptyEl);
      return;
    }

    scores.forEach((sc, idx) => {
      const isActive = sc.id === currentMeta.id;
      const isConfirming = pendingDeleteId === sc.id;
      const isDeleting = deletingScoreId === sc.id;

      const row = document.createElement("div");
      row.className =
        "score-row" +
        (isActive ? " is-active" : "") +
        (isConfirming || isDeleting ? " is-confirming" : "");
      row.dataset.scoreId = sc.id;

      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      mainBtn.className = "score-row__main";
      mainBtn.disabled = isDeleting;

      const art = document.createElement("div");
      art.className = "score-row__art";

      const metaBox = document.createElement("div");
      metaBox.className = "score-row__meta";

      const titleP = document.createElement("p");
      titleP.className = "score-row__title";
      titleP.textContent = sc.title || sc.id;

      const partsDesc = (sc.parts || []).length > 1 ? `${sc.parts.length} 乐器分谱` : "钢琴独奏";
      const bars = sc.totalMeasures || sc.measureCount || "—";
      const origin = sanitizeOriginSubtitle(sc.subtitleCn) || sanitizeOriginSubtitle(sc.subtitleEn);
      const subParts = [origin, `${bars} 小节`, partsDesc].filter(Boolean);

      const subP = document.createElement("p");
      subP.className = "score-row__sub";
      subP.textContent = subParts.join(" · ");

      metaBox.appendChild(titleP);
      metaBox.appendChild(subP);
      mainBtn.appendChild(art);
      mainBtn.appendChild(metaBox);

      mainBtn.addEventListener("click", async () => {
        if (pendingDeleteId) {
          pendingDeleteId = null;
          renderScoreList(currentLibrary);
          return;
        }
        if (sc.id === currentMeta.id && !currentPartSlug) return;
        mainBtn.disabled = true;
        try {
          await onLoadScore(sc.id, null);
          renderScoreList(currentLibrary);
        } finally {
          mainBtn.disabled = false;
        }
      });

      if (webEdition) {
        row.appendChild(mainBtn);
        list.appendChild(row);
        return;
      }
      const actions = document.createElement("div");
      actions.className = "score-row__actions";

      if (isConfirming || isDeleting) {
        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "score-row__confirm";
        confirmBtn.dataset.confirmDelete = sc.id;
        confirmBtn.disabled = isDeleting;
        confirmBtn.textContent = isDeleting ? "删除中…" : "确认删除";
        confirmBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          handleDeleteScore(sc, idx);
        });

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "score-row__cancel";
        cancelBtn.dataset.cancelDelete = sc.id;
        cancelBtn.disabled = isDeleting;
        cancelBtn.textContent = "取消";
        cancelBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          pendingDeleteId = null;
          renderScoreList(currentLibrary);
        });

        actions.appendChild(confirmBtn);
        actions.appendChild(cancelBtn);
      } else {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "score-row__del";
        delBtn.dataset.deleteScore = sc.id;
        delBtn.dataset.hint = sc.isPreset ? "从曲库移除" : "删除曲目";
        delBtn.setAttribute("aria-label", `删除曲目 ${sc.title || sc.id}`);
        delBtn.innerHTML = ICON_TRASH;
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          pendingDeleteId = sc.id;
          renderScoreList(currentLibrary);
        });
        actions.appendChild(delBtn);
      }

      row.appendChild(mainBtn);
      row.appendChild(actions);
      list.appendChild(row);
    });
  }

  // 从曲库或空白谱面导入本地乐谱
  const fileInput = $("scoreFileInput");
  $("btnUploadScore").addEventListener("click", () => fileInput.click());
  $("btnStageImport")?.addEventListener("click", () => {
    openDrawer("library");
    fileInput.click();
  });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    await handleUploadFile(file);
  });

  async function handleUploadFile(file) {
    if (webEdition) return;
    const hint = $("uploadHint");
    hint.textContent = `正在解析并导入「${file.name}」…`;
    try {
      const res = await uploadScoreFile(file);
      const score = res.score;
      hint.textContent = `已导入「${score.title}」（${score.totalMeasures} 小节，${score.parts.length} 声部）`;
      await onLoadScore(score.id, null);
      const library = await getScoreLibrary();
      renderScoreList(library);
    } catch (err) {
      hint.textContent = `导入失败：${err.message}`;
    }
  }

  // 舞台全域拖拽导入乐谱
  const dropOverlay = $("dropOverlay");
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (webEdition) return;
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
    if (webEdition) return;
    if (!/\.(musicxml|xml|mxl|mid|midi)$/i.test(file.name)) return;
    openDrawer("library");
    await handleUploadFile(file);
  });

  // 初始渲染当前曲目头部与刻度
  renderScoreHeaderAndTicks(meta, activePartSlug);

  return {
    updateChrome,
    cancelScoreDrag: scoreNavigation.cancel,
    openDrawer,
    closeDrawers,
    reveal,
    setScoreState: renderScoreHeaderAndTicks,
    refreshSoundFontPresets,
    syncStageInstrumentToPart,
    applyFlProjectMatch,
  };
}
