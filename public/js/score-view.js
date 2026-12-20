/**
 * ScoreView — one OSMD instance per engraved system.
 *
 * Key guarantees:
 * - Adaptive zoom-to-fit ensures every single-system slice stays on 1 horizontal staffline (zero dropped measures).
 * - Multi-part tall systems (e.g. 4-instrument quartet) smoothly scale vertically to fit inside the 364px score stage.
 * - OSMD Pitch.halfTone (+12 -> standard MIDI) maps accurately to notehead SVGs for LH (#0a7883) / RH (#b93b5d) coloring.
 * - Clean tempo+metronome inline alignment, deduplicated stacked fermatas, and unclipped measure numbers & grand-staff braces.
 */
const LAYER_H = 364;
const CONTENT_W = 1176;
const HAND_COLOR = { 1: "#b93b5d", 2: "#0a7883" };

export class ScoreView {
  constructor({ sheet, tint, cursor, numberEl }) {
    this.sheet = sheet;
    this.viewport = sheet?.parentElement || null;
    this.tint = tint;
    this.overlay = tint?.parentElement || null;
    this.cursorEl = cursor;
    this.numberEl = numberEl;
    this.systems = [];
    this.measureSystem = new Map();
    this.measureGeo = new Map();
    this.beats = new Map();
    this.noteIndex = new Map();
    this.measureTieIndex = new Map();
    this.currentSi = -1;
    this.painted = [];
    this.lastSig = "";
    this.pedalOn = false;
  }

  clear() {
    this.resetPainted();
    this.sheet.innerHTML = "";
    this.sheet.style.height = "";
    if (this.overlay) this.overlay.style.height = "";
    if (this.viewport) {
      this.viewport.classList.remove("is-scrollable", "is-seekable");
      this.viewport.scrollTop = 0;
    }
    this.systems = [];
    this.measureSystem.clear();
    this.measureGeo.clear();
    this.beats.clear();
    this.noteIndex.clear();
    this.measureTieIndex.clear();
    this.currentSi = -1;
    this.lastSig = "";
    this.tint.style.opacity = "0";
    this.cursorEl.style.opacity = "0";
    this.numberEl.style.opacity = "0";
  }

  async load(defs, onProgress, options = {}) {
    const lib = window.opensheetmusicdisplay;
    if (!lib) throw new Error("OpenSheetMusicDisplay is not loaded");
    const OSMD = lib.OpenSheetMusicDisplay;
    const isMultiPart = Boolean(options.isMultiPart);

    this.clear();

    for (let i = 0; i < defs.length; i++) {
      const def = defs[i];
      const div = document.createElement("div");
      div.className = "system-view";
      this.sheet.appendChild(div);

      const osmd = new OSMD(div, {
        autoResize: false,
        backend: "svg",
        drawTitle: false,
        drawSubtitle: false,
        drawComposer: false,
        drawLyricist: false,
        drawPartNames: isMultiPart,
        drawPartAbbreviations: isMultiPart,
        drawMeasureNumbers: false,
        drawCredits: false,
        drawMetronomeMarks: true,
        followCursor: false,
        renderSingleHorizontalStaffline: false,
        pageFormat: "Endless",
        drawingParameters: "compacttight",
      });

      // OSMD 在载入时就会合并连续休止小节。保留每一小节，红线才能定位到休止段。
      osmd.rules.RenderMultipleRestMeasures = false;
      await osmd.load(def.xml);
      const countInSystem = Math.max(1, def.end - def.start + 1);
      this.applyRules(osmd, countInSystem, isMultiPart);

      // 若密集谱面在 Zoom=1.0 下自动换行成多行，则逐步微调 Zoom 使其完整留在单行系统内，绝不丢小节
      const zoomCandidates = [1.0, 0.93, 0.87, 0.81, 0.75, 0.69];
      for (const z of zoomCandidates) {
        osmd.Zoom = z;
        osmd.render();
        if (this.hasMultipleLines(div)) continue;
        if (!this.hasOverflowingNote(div)) break;
        // 密集的小节首次排版偶尔会把最后的休止符挤出小节线，导致红线在末拍回退。
        // 先用已测得的字形宽度重新排同一行，仍然越界才缩小。
        osmd.render();
        if (!this.hasMultipleLines(div) && !this.hasOverflowingNote(div)) break;
      }

      const svg = div.querySelector("svg");
      if (svg) {
        svg.style.display = "block";
        svg.style.width = `${CONTENT_W}px`;
        svg.style.overflow = "visible";
        svg.style.pointerEvents = "none";
      }
      this.indexSystem({ def, div, svg, osmd, si: i, start: def.start, isMultiPart });
      if (onProgress) onProgress(i + 1, defs.length);
    }

    for (const sys of this.systems) {
      sys.div.style.visibility = "hidden";
      sys.div.style.display = "none";
    }
    if (this.systems.length > 0) {
      this.activate(0);
      this.viewport?.classList.add("is-seekable");
    }
  }

  hasMultipleLines(div) {
    const lineIds = new Set();
    for (const staff of div.querySelectorAll(".osmd-staffline")) {
      const match = /^osmd-staffline(\d+)-/.exec(staff.id);
      if (match) lineIds.add(match[1]);
      if (lineIds.size > 1) return true;
    }
    return false;
  }

  hasOverflowingNote(div) {
    for (const measure of div.querySelectorAll(".vf-measure")) {
      const stave = measure.querySelector(".vf-stave")?.getBBox();
      const heads = measure.querySelectorAll(".vf-notehead");
      if (!stave || !heads.length) continue;
      const head = heads[heads.length - 1].getBBox();
      if (head.x + head.width / 2 >= stave.x + stave.width) return true;
    }
    return false;
  }

  applyRules(osmd, measuresInSystem = 4, isMultiPart = false) {
    const r = osmd.rules || osmd.EngravingRules;
    if (!r) return;
    const wanted = {
      PageLeftMargin: isMultiPart ? 1.8 : 1.0,
      PageRightMargin: 1.0,
      PageTopMargin: 0,
      PageBottomMargin: 0,
      StaffDistance: isMultiPart ? 7.2 : 13.3,
      BetweenStaffDistance: isMultiPart ? 6.5 : 13.3,
      MinimumStaffDistance: isMultiPart ? 6.0 : 13.3,
      AutoBeamNotes: true,
      RenderMeasureNumbers: false,
      DrawMeasureNumbers: false,
      RenderTitle: false,
      RenderComposer: false,
      RenderLyricist: false,
      RenderPartNames: isMultiPart,
      StretchLastSystemLine: true,
      LastSystemMaxScalingFactor: 1.6,
      RenderXMeasuresPerLineAkaSystem: measuresInSystem,
      NewSystemAtXMLNewSystemAttribute: false,
      DefaultFontFamily: "Noto Serif",
      DefaultFontWeight: "400",
    };
    for (const [key, value] of Object.entries(wanted)) {
      try {
        if (key in r) r[key] = value;
      } catch {
        /* rule absent in this build */
      }
    }
  }

  svgMetrics(svg) {
    if (!svg) return { vbX: 0, vbY: 0, sx: 1, sy: 1 };
    const vb = svg.viewBox && svg.viewBox.baseVal;
    const cssW = CONTENT_W;
    const attrW = parseFloat(svg.getAttribute("width")) || CONTENT_W;
    const attrH = parseFloat(svg.getAttribute("height")) || 0;
    const vbX = vb && vb.width > 0 ? vb.x : 0;
    const vbY = vb && vb.height > 0 ? vb.y : 0;
    const sx = vb && vb.width > 0 ? cssW / vb.width : 1;
    // 若 CSS 强制设置了宽度导致与 width 属性不同，高度同样按比例映射
    const cssH = attrH > 0 ? attrH * (cssW / attrW) : vb && vb.width > 0 ? cssW * (vb.height / vb.width) : 0;
    const sy = vb && vb.height > 0 && cssH > 0 ? cssH / vb.height : sx;
    return { vbX, vbY, sx, sy };
  }

  toCssBox(el, sys) {
    const b = el.getBBox();
    return {
      x: (b.x - sys.vbX) * sys.sx,
      y: (b.y - sys.vbY) * sys.sy,
      width: b.width * sys.sx,
      height: b.height * sys.sy,
    };
  }

  indexSystem({ def, div, svg, osmd, si, start, isMultiPart }) {
    const { vbX, vbY, sx, sy } = this.svgMetrics(svg);
    const sys = {
      si,
      start,
      div,
      svg,
      osmd,
      vbX,
      vbY,
      sx,
      sy,
      top: Infinity,
      bottom: -Infinity,
      left: Infinity,
      right: -Infinity,
      staffTop: null,
      staffBottom: null,
      measures: new Map(),
      offsetX: 0,
      offsetY: 0,
      scale: 1,
      firstMeasure: start - 1,
    };

    let staffTopUser = null;
    if (svg) {
      this.dedupeStackedFermatas(svg);

      for (const g of svg.querySelectorAll(".vf-stave")) {
        try {
          const ub = g.getBBox();
          if (staffTopUser == null || ub.y < staffTopUser) staffTopUser = ub.y;
        } catch {
          continue;
        }
      }
      // settleTempo 操作 SVG 内部用户坐标系，必须在转换为 CSS 像素前使用 staffTopUser
      if (staffTopUser != null) {
        this.settleTempo(svg, staffTopUser);
      }

      for (const g of svg.querySelectorAll(".osmd-staffline")) {
        let b;
        try {
          b = this.toCssBox(g, sys);
        } catch {
          continue;
        }
        sys.top = Math.min(sys.top, b.y);
        sys.bottom = Math.max(sys.bottom, b.y + b.height);
        sys.left = Math.min(sys.left, b.x);
        sys.right = Math.max(sys.right, b.x + b.width);
      }
      for (const g of svg.querySelectorAll(".vf-stave")) {
        let b;
        try {
          b = this.toCssBox(g, sys);
        } catch {
          continue;
        }
        if (sys.staffTop == null || b.y < sys.staffTop) sys.staffTop = b.y;
        if (sys.staffBottom == null || b.y + b.height > sys.staffBottom) sys.staffBottom = b.y + b.height;
      }
      // Also include top-level expression/rehearsal/metronome groups in sys.top so nothing clips at y=0
      for (const g of svg.querySelectorAll("g.vf-rehearsal, g.vf-stavetempo, g.osmd-tempo, g.vf-text")) {
        let b;
        try {
          b = this.toCssBox(g, sys);
        } catch {
          continue;
        }
        if (b.height > 0 && b.width > 0) {
          sys.top = Math.min(sys.top, b.y);
          sys.bottom = Math.max(sys.bottom, b.y + b.height);
        }
      }
    }

    if (!Number.isFinite(sys.top)) {
      sys.top = 0;
      sys.bottom = 200;
    }
    if (sys.staffTop == null) {
      sys.staffTop = sys.top;
      sys.staffBottom = sys.bottom;
    }

    // Re-measure total content bounds in CSS pixels after tempo repositioning
    if (svg) {
      let minY = sys.staffTop;
      let maxY = sys.staffBottom;
      for (const g of svg.querySelectorAll(".osmd-staffline, g.vf-rehearsal, g.vf-stavetempo, g.osmd-tempo")) {
        try {
          const b = this.toCssBox(g, sys);
          if (b.height > 0 && b.width > 0) {
            minY = Math.min(minY, b.y);
            maxY = Math.max(maxY, b.y + b.height);
          }
        } catch {
          /* ignore */
        }
      }
      sys.top = minY - 2;
      sys.bottom = maxY + 2;
    }

    if (svg) {
      for (const el of svg.querySelectorAll(".vf-measure")) {
        const mm = /^osmd-m(\d+)-(\d+)$/.exec(el.id || "");
        if (!mm) continue;
        const local = Number(mm[1]);
        const mi = start - 1 + local;
        const stave = el.querySelector(".vf-stave") || el;
        let b;
        try {
          b = this.toCssBox(stave, sys);
        } catch {
          continue;
        }
        const rec = {
          mi,
          si,
          left: b.x,
          right: b.x + b.width,
          top: b.y,
          bottom: b.y + b.height,
        };
        const prev = sys.measures.get(mi);
        if (!prev) sys.measures.set(mi, rec);
        else {
          prev.left = Math.min(prev.left, rec.left);
          prev.right = Math.max(prev.right, rec.right);
          prev.top = Math.min(prev.top, rec.top);
          prev.bottom = Math.max(prev.bottom, rec.bottom);
        }
        this.measureSystem.set(mi, si);
        this.measureGeo.set(mi, sys.measures.get(mi));
      }
    }

    // 计算最优垂直位移与多声部等比缩放（多乐器居中、单谱表垂直居中、双行大谱表 1:1 保持 y=111 基准）
    const contentH = Math.max(50, sys.bottom - sys.top);
    const staffSpan = Math.max(36, sys.staffBottom - sys.staffTop);
    const maxAvailH = LAYER_H - 16;
    if (contentH > maxAvailH || isMultiPart) {
      sys.scale = contentH > maxAvailH ? Math.max(0.54, maxAvailH / contentH) : 1;
      const scaledH = contentH * sys.scale;
      sys.scrollable = scaledH > LAYER_H - 4;
      sys.viewH = sys.scrollable ? Math.ceil(scaledH + 20) : LAYER_H;
      sys.offsetY = sys.scrollable
        ? 10 - sys.top * sys.scale
        : (LAYER_H - scaledH) / 2 - sys.top * sys.scale;
      const contentW = Number.isFinite(sys.right) && Number.isFinite(sys.left) ? sys.right - sys.left : CONTENT_W;
      const scaledW = contentW * sys.scale;
      sys.offsetX = sys.scale < 0.999 ? Math.max(0, (CONTENT_W - scaledW) / 2 - (Number.isFinite(sys.left) ? sys.left * sys.scale : 0)) : 0;
    } else if (staffSpan < 90) {
      // 单行独立分谱（如小提琴/大提琴/长笛）：在 364px 谱面舞台中舒适垂直居中
      sys.scale = 1;
      sys.offsetX = 0;
      sys.offsetY = Math.max(12 - sys.top, (LAYER_H - contentH) / 2 - sys.top);
    } else {
      const desiredOffset = 111 - sys.staffTop;
      const minOffset = 10 - sys.top;
      const maxOffset = Math.max(minOffset, LAYER_H - 12 - sys.bottom);
      sys.offsetY = Math.min(maxOffset, Math.max(minOffset, desiredOffset));
      sys.offsetX = 0;
      sys.scale = 1;
    }

    div.style.transformOrigin = "0 0";
    if (sys.scale < 0.999) {
      div.style.transform = `translate(${sys.offsetX.toFixed(2)}px, ${sys.offsetY.toFixed(2)}px) scale(${sys.scale.toFixed(4)})`;
    } else {
      div.style.transform = `translateY(${sys.offsetY.toFixed(2)}px)`;
    }

    this.systems.push(sys);
    this.indexSystemNotes(sys, osmd, start);
  }

  /**
   * 去除同一和弦多个音符重复标注 <fermata/> 导致的双延长号上下堆叠问题（严格排除音符符头 .vf-notehead）
   */
  dedupeStackedFermatas(svg) {
    if (!svg) return;
    const fermatas = [];
    for (const modGroup of svg.querySelectorAll("g.vf-modifiers")) {
      const parentNote = modGroup.closest(".vf-stavenote");
      let noteTop = Infinity;
      if (parentNote) {
        for (const nh of parentNote.querySelectorAll(".vf-notehead")) {
          try {
            noteTop = Math.min(noteTop, nh.getBBox().y);
          } catch {
            /* ignore */
          }
        }
      }
      for (const el of modGroup.querySelectorAll("path")) {
        if (el.closest(".vf-notehead")) continue;
        try {
          const b = el.getBBox();
          // 仅匹配位于符头上方的延长号弧线（宽 16..30px、高 8..18px）
          if (b.width >= 16 && b.width <= 30 && b.height >= 8 && b.height <= 18 && b.y + b.height <= noteTop + 4) {
            fermatas.push({ el, x: b.x + b.width / 2, y: b.y });
          }
        } catch {
          /* ignore */
        }
      }
    }
    if (fermatas.length < 2) return;
    fermatas.sort((a, b) => a.x - b.x || a.y - b.y);
    const kept = [];
    for (const f of fermatas) {
      const dup = kept.find((k) => Math.abs(k.x - f.x) < 12 && Math.abs(k.y - f.y) < 34);
      if (dup) {
        f.el.remove();
      } else {
        kept.push(f);
      }
    }
  }

  /**
   * Aligns rehearsal box + tempo words + metronome ("[A] cantabile (♩ = 64)") cleanly on a single baseline without collisions.
   */
  settleTempo(svg, staffTop) {
    if (!svg) return;
    const words = Array.from(svg.querySelectorAll("g.vf-text.osmd-tempo")).find((g) =>
      /Dolce|cantabile|moto|sostenuto|delicato|tempo|slancio|maestoso|scorrevole|prima|animato|marcato|espressivo|sonoro|leggiero|brillante|mosso/i.test(
        g.textContent || ""
      )
    );
    const met = svg.querySelector("g.vf-stavetempo");
    const reh = svg.querySelector("g.vf-rehearsal");
    if (!words && !met) return;

    const NS = "http://www.w3.org/2000/svg";
    const addParens = (metGroup, mb) => {
      if (metGroup.dataset.parensAdded === "1") return;
      metGroup.dataset.parensAdded = "1";
      const bpm = metGroup.querySelector("text");
      const baseY = bpm && bpm.getAttribute("y") ? Number(bpm.getAttribute("y")) : mb.y + mb.height;
      const size = bpm && bpm.getAttribute("font-size") ? bpm.getAttribute("font-size") : "17.5";
      const mk = (txt, x) => {
        const t = document.createElementNS(NS, "text");
        t.textContent = txt;
        t.setAttribute("x", String(x));
        t.setAttribute("y", String(baseY));
        t.setAttribute("font-size", size);
        t.setAttribute("font-family", "Noto Serif");
        t.setAttribute("font-weight", "400");
        t.setAttribute("font-style", "normal");
        t.setAttribute("fill", "#141011");
        return t;
      };
      metGroup.appendChild(mk("(", mb.x - 6.5));
      metGroup.appendChild(mk(")", mb.x + mb.width + 2));
    };

    if (words && /Dolce,\s*rubato/i.test(words.textContent || "")) {
      let wb;
      try {
        wb = words.getBBox();
      } catch {
        return;
      }
      const dx = 92 - wb.x;
      const dy = staffTop - 16 - (wb.y + wb.height);
      words.setAttribute("transform", `translate(${dx.toFixed(2)} ${dy.toFixed(2)})`);

      if (!met) return;
      let mb;
      try {
        mb = met.getBBox();
      } catch {
        return;
      }
      const mx = wb.x + wb.width + 13 + dx;
      const my = wb.y + wb.height + dy - 0.5;
      met.setAttribute("transform", `translate(${(mx - mb.x).toFixed(2)} ${(my - mb.height - mb.y).toFixed(2)})`);
      addParens(met, mb);
    } else if (words && met) {
      try {
        const wb = words.getBBox();
        const mb = met.getBBox();
        let wdx = 0;
        let wdy = 0;
        const mx0 = wb.x + wb.width + 13;
        const my0 = wb.y + wb.height - 0.5;
        // 检测是否有排练号方框（OSMD 渲染为独立 <g>/rect+单字母 text）与移位后的节拍器重叠，若重叠则将速度词与节拍器整体右移至排练号右侧
        const rehBox = Array.from(svg.querySelectorAll("g")).find((g) => {
          if (g === words || g === met || g.contains(words) || g.contains(met)) return false;
          const t = (g.textContent || "").trim();
          if (!/^[A-J]$/.test(t) || !g.querySelector("rect, path")) return false;
          try {
            const rb = g.getBBox();
            return rb.width > 10 && rb.width < 36 && rb.height > 10 && rb.height < 36 && rb.y < staffTop;
          } catch {
            return false;
          }
        });
        if (rehBox) {
          const rb = rehBox.getBBox();
          const metLeft = mx0 - 8;
          const metRight = mx0 + mb.width + 10;
          const metTop = my0 - mb.height;
          const metBot = my0 + 2;
          const overlapsX = metLeft < rb.x + rb.width + 4 && metRight > rb.x - 4;
          const overlapsY = metTop < rb.y + rb.height + 4 && metBot > rb.y - 4;
          if (overlapsX && overlapsY) {
            wdx = rb.x + rb.width + 12 - wb.x;
            wdy = rb.y + rb.height - (wb.y + wb.height);
            words.setAttribute("transform", `translate(${wdx.toFixed(2)} ${wdy.toFixed(2)})`);
          }
        }
        const mx = wb.x + wb.width + wdx + 13;
        const my = wb.y + wb.height + wdy - 0.5;
        met.setAttribute("transform", `translate(${(mx - mb.x).toFixed(2)} ${(my - mb.height - mb.y).toFixed(2)})`);
        addParens(met, mb);
      } catch {
        /* ignore */
      }
    }
  }

  noteX(gn, sys) {
    try {
      const nh = gn.getNoteheadSVGs ? gn.getNoteheadSVGs() : null;
      const el = Array.isArray(nh) ? nh[0] : nh;
      if (el && el.getBBox) {
        const b = el.getBBox();
        if (b.width > 0) return (b.x + b.width / 2 - sys.vbX) * sys.sx;
      }
      const pos = gn.PositionAndShape && gn.PositionAndShape.AbsolutePosition;
      if (pos) return (pos.x * 10 + 1 - sys.vbX) * sys.sx;
    } catch {
      /* ignore */
    }
    return null;
  }

  indexSystemNotes(sys, osmd, start) {
    const gs = osmd && osmd.GraphicSheet;
    const list = gs && gs.measureList ? gs.measureList : [];
    for (let local = 0; local < list.length; local++) {
      const mi = start - 1 + local;
      const geo = this.measureGeo.get(mi);
      const beatXs = new Map();
      const restBeatXs = new Map();
      let measureBeats = 4;
      for (const gm of list[local] || []) {
        if (!gm) continue;
        const durObj = gm.parentSourceMeasure && gm.parentSourceMeasure.Duration;
        if (durObj) {
          const durVal = durObj.RealValue !== undefined ? durObj.RealValue : durObj.realValue;
          if (durVal > 0) measureBeats = durVal * 4;
        }
        for (const gse of gm.staffEntries || []) {
          const ts = gse.relInMeasureTimestamp;
          const whole = ts ? (ts.RealValue !== undefined ? ts.RealValue : ts.realValue || 0) : 0;
          const beat = whole * 4;
          for (const gve of gse.graphicalVoiceEntries || []) {
            for (const gn of gve.notes || []) {
              const x = this.noteX(gn, sys);
              const isRest = Boolean(gn.sourceNote && gn.sourceNote.isRest && gn.sourceNote.isRest());
              // OSMD Pitch.halfTone is 12 semitones below standard MIDI (C4 = 48 in OSMD, 60 in MIDI)
              const halfTone = !isRest && gn.sourceNote && gn.sourceNote.Pitch ? gn.sourceNote.Pitch.halfTone : null;
              const midi = halfTone != null ? halfTone + 12 : null;
              if (x != null) {
                const targetMap = isRest ? restBeatXs : beatXs;
                if (!targetMap.has(beat)) targetMap.set(beat, []);
                targetMap.get(beat).push(x);
              }
              if (x != null && midi != null) {
                const lenObj = gn.sourceNote && gn.sourceNote.Length;
                const dur = lenObj ? ((lenObj.RealValue !== undefined ? lenObj.RealValue : lenObj.realValue) || 0) * 4 : 0;
                const noteTie = gn.sourceNote && gn.sourceNote.NoteTie;
                const isTieStop = Boolean(noteTie && noteTie.StartNote && noteTie.StartNote !== gn.sourceNote);
                const entry = {
                  gn,
                  beat,
                  dur,
                  midi,
                  isTieStop,
                  uid: `${mi}|${Math.round(beat * 1000)}|${midi}|${gn.vfnoteIndex ?? 0}`,
                };
                const key = `${mi}|${Math.round(beat * 1000)}|${midi}`;
                if (!this.noteIndex.has(key)) this.noteIndex.set(key, []);
                this.noteIndex.get(key).push(entry);
                if (isTieStop) {
                  const tieKey = `${mi}|${midi}`;
                  if (!this.measureTieIndex.has(tieKey)) this.measureTieIndex.set(tieKey, []);
                  this.measureTieIndex.get(tieKey).push(entry);
                }
              }
            }
          }
        }
      }
      const pts = [];
      const allBeats = new Set([...beatXs.keys(), ...restBeatXs.keys()]);
      for (const beat of allBeats) {
        const xs = beatXs.get(beat) || restBeatXs.get(beat);
        if (xs && xs.length) {
          pts.push({ beat, x: xs.reduce((a, b) => a + b, 0) / xs.length });
        }
      }
      pts.sort((a, b) => a.beat - b.beat);
      if (!pts.length || pts[0].beat > 0.001) {
        pts.unshift({ beat: 0, x: geo ? geo.left + 8 : 8 });
      }
      if (!pts.length || pts[pts.length - 1].beat < measureBeats - 1e-4) {
        pts.push({ beat: measureBeats, x: geo ? geo.right : CONTENT_W });
      }
      this.beats.set(mi, pts);
    }
  }

  activate(si) {
    if (si === this.currentSi) return;
    const next = this.systems[si];
    if (!next) return;
    const prev = this.systems[this.currentSi];
    if (prev) {
      prev.div.style.visibility = "hidden";
      prev.div.style.display = "none";
    }
    next.div.style.display = "block";
    next.div.style.visibility = "visible";
    this.currentSi = si;
    const isScroll = Boolean(next.scrollable);
    if (this.viewport) {
      this.viewport.classList.toggle("is-scrollable", isScroll);
      // 总谱翻行后继续查看刚才的声部，换曲或进出分谱时回到顶部。
      if (!isScroll || !prev?.scrollable) this.viewport.scrollTop = 0;
    }
    this.sheet.style.height = isScroll ? `${next.viewH}px` : "";
    if (this.overlay) this.overlay.style.height = isScroll ? `${next.viewH}px` : "";

    const first = next.firstMeasure;
    if (first != null && first > 0 && this.measureGeo.has(first)) {
      const geo = this.measureGeo.get(first);
      this.numberEl.textContent = String(first + 1);
      const x = next.offsetX + geo.left * next.scale - 6;
      const y = Math.max(2, geo.top * next.scale + next.offsetY - 34 * next.scale);
      this.numberEl.style.left = `${x.toFixed(2)}px`;
      this.numberEl.style.top = `${y.toFixed(2)}px`;
      this.numberEl.style.opacity = "1";
    } else {
      this.numberEl.style.opacity = "0";
    }
  }

  setSystem(si) {
    this.activate(si);
  }

  setMeasure(mi) {
    const geo = this.measureGeo.get(mi);
    const sys = geo ? this.systems[geo.si] : null;
    if (!geo || !sys) {
      this.tint.style.opacity = "0";
      return;
    }
    this.tint.style.opacity = "1";
    const s = sys.scale;
    const staffH = Math.max(40, sys.staffBottom - sys.staffTop);
    const padY = staffH < 80 ? 22 : 20;
    const maxH = sys.viewH || LAYER_H;
    const top = Math.max(0, (sys.staffTop - padY) * s + sys.offsetY);
    const height = Math.min(maxH - top, (staffH + padY * 2) * s);
    this.tint.style.left = `${(sys.offsetX + geo.left * s + 3).toFixed(2)}px`;
    this.tint.style.top = `${top.toFixed(2)}px`;
    this.tint.style.width = `${Math.max(0, (geo.right - geo.left) * s - 4).toFixed(2)}px`;
    this.tint.style.height = `${height.toFixed(2)}px`;
  }

  cursorX(mi, beat) {
    const pts = this.beats.get(mi);
    const geo = this.measureGeo.get(mi);
    if (!pts || pts.length === 0) return geo ? geo.left : 0;
    if (beat <= pts[0].beat) return pts[0].x;
    for (let i = 1; i < pts.length; i++) {
      if (beat <= pts[i].beat) {
        const a = pts[i - 1];
        const b = pts[i];
        const span = b.beat - a.beat;
        const f = span > 1e-6 ? (beat - a.beat) / span : 0;
        return a.x + (b.x - a.x) * f;
      }
    }
    return Math.max(...pts.map((p) => p.x));
  }

  // 与 cursorX 共用实际排版坐标，避免按小节宽度均分时错过密集音符和谱号后的首拍。
  positionAtX(si, sheetX) {
    const sys = this.systems[si];
    if (!sys || !Number.isFinite(sheetX)) return null;
    const x = (sheetX - sys.offsetX) / sys.scale;
    let geo = null;
    for (const bar of sys.measures.values()) {
      if (bar.left <= x && (!geo || bar.left > geo.left)) geo = bar;
    }
    geo ??= sys.measures.get(sys.firstMeasure);
    if (!geo) return null;
    const mi = geo.mi;
    const pts = this.beats.get(mi);
    if (!pts?.length || x <= pts[0].x) return { mi, beat: 0 };

    // 符头附近吸附到准确起音，其余位置可连续拖动。小节末的辅助坐标不参与吸附。
    let nearest = pts[0];
    for (let i = 1; i < pts.length - 1; i++) {
      if (Math.abs(pts[i].x - x) < Math.abs(nearest.x - x)) nearest = pts[i];
    }
    if (Math.abs(nearest.x - x) * sys.scale <= 6) return { mi, beat: nearest.beat };
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      if (x <= b.x && b.x > a.x) {
        const f = (x - a.x) / (b.x - a.x);
        return { mi, beat: a.beat + f * (b.beat - a.beat) };
      }
    }
    return { mi, beat: pts.at(-1).beat };
  }

  setCursor(mi, beat) {
    const geo = this.measureGeo.get(mi);
    const sys = geo ? this.systems[geo.si] : null;
    if (!geo || !sys) {
      this.cursorEl.style.opacity = "0";
      return;
    }
    this.cursorEl.style.opacity = "1";
    const s = sys.scale;
    const staffH = Math.max(40, sys.staffBottom - sys.staffTop);
    const padY = staffH < 80 ? 32 : 33;
    const maxH = sys.viewH || LAYER_H;
    const top = Math.max(2, (sys.staffTop - padY) * s + sys.offsetY);
    const height = Math.min(maxH - top - 2, (staffH + padY * 2) * s);
    const x = sys.offsetX + this.cursorX(mi, beat) * s;
    this.cursorEl.style.left = `${x.toFixed(2)}px`;
    this.cursorEl.style.top = `${top.toFixed(2)}px`;
    this.cursorEl.style.height = `${height.toFixed(2)}px`;
  }

  resetPainted() {
    for (const item of this.painted) {
      if (item.fill === null) item.el.removeAttribute("fill");
      else item.el.setAttribute("fill", item.fill);
      if (item.stroke === null) item.el.removeAttribute("stroke");
      else item.el.setAttribute("stroke", item.stroke);
      if (item.sw === null) item.el.removeAttribute("stroke-width");
      else item.el.setAttribute("stroke-width", item.sw);
    }
    this.painted = [];
  }

  paint(active, currentBeat = null) {
    // 先解析当前拍位下真正应着色的谱面符头（严格受记谱时值 [beat, beat+dur) 约束，避免任意音符延迟复黑）
    const resolved = [];
    const seen = new Set();
    for (const note of active) {
      const beatKey = Math.round(note.beat * 1000);
      let entries = this.noteIndex.get(`${note.mi}|${beatKey}|${note.pitch}`);
      // 容错 ±4ms 拍位量化误差（三连音/32 分音符）与同拍 ±1 半音临时升降号拼写差异
      if (!entries) {
        for (const delta of [-1, 1, -2, 2, -4, 4]) {
          entries = this.noteIndex.get(`${note.mi}|${beatKey + delta}|${note.pitch}`);
          if (entries) break;
        }
      }
      if (!entries) {
        for (const dp of [1, -1]) {
          entries = this.noteIndex.get(`${note.mi}|${beatKey}|${note.pitch + dp}`);
          if (entries) break;
        }
      }
      if (!entries) continue;

      const color = note.color || HAND_COLOR[note.hand] || HAND_COLOR[1];
      for (const entry of entries) {
        let targetEntry = entry;
        if (currentBeat != null && entry.dur > 0) {
          if (currentBeat < entry.beat - 0.015) continue;
          if (currentBeat >= entry.beat + entry.dur - 1e-3) {
            // 若该音由小节内延音线拆分为多个分段，自动切换到当前拍位对应的后续延音符头
            const ties = this.measureTieIndex.get(`${note.mi}|${entry.midi}`);
            const cont =
              ties &&
              ties.find(
                (c) =>
                  c.beat >= entry.beat + entry.dur - 0.02 &&
                  currentBeat >= c.beat - 1e-3 &&
                  currentBeat < c.beat + c.dur - 1e-3
              );
            if (!cont) continue;
            targetEntry = cont;
          }
        }
        if (seen.has(targetEntry.gn)) continue;
        seen.add(targetEntry.gn);
        resolved.push({ entry: targetEntry, color });
      }
    }

    const sig = resolved
      .map((r) => `${r.entry.uid}:${r.color}`)
      .sort()
      .join(",");
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.resetPainted();
    if (!resolved.length) return;

    const seenEls = new Set();
    for (const { entry, color } of resolved) {
      const gn = entry.gn;
      let heads;
      try {
        heads = gn.getNoteheadSVGs ? gn.getNoteheadSVGs() : null;
      } catch {
        heads = null;
      }
      if (!heads) continue;
      const arr = Array.isArray(heads) ? heads : [heads];
      // OSMD 和弦的 getNoteheadSVGs() 会返回整柱和弦全部符头；按 vfnoteIndex 精准锁定当前单音符头，防止同和弦串色
      const exactHeads =
        Number.isInteger(gn.vfnoteIndex) && gn.vfnoteIndex >= 0 && gn.vfnoteIndex < arr.length
          ? [arr[gn.vfnoteIndex]]
          : arr;
      for (const head of exactHeads) {
        if (!head) continue;
        const targets = head.tagName === "g" ? [...head.querySelectorAll("path, ellipse, circle, use")] : [head];
        for (const el of targets) {
          // 按 DOM 节点去重防止覆盖原始黑色属性导致残留着色
          if (seenEls.has(el)) continue;
          seenEls.add(el);
          const fill = el.getAttribute("fill");
          const stroke = el.getAttribute("stroke");
          const sw = el.getAttribute("stroke-width");
          this.painted.push({ el, fill, stroke, sw });
          const hollow = fill === "none" || fill === "#fff" || fill === "#ffffff" || fill === "white";
          if (hollow) {
            el.setAttribute("stroke", color);
            el.setAttribute("stroke-width", sw || "1.6");
          } else {
            el.setAttribute("fill", color);
            if (stroke && stroke !== "none") el.setAttribute("stroke", color);
          }
        }
      }
    }
  }

  update(snap) {
    const mi = snap.mi;
    this.setSystem(this.systemOfMeasure(mi));
    this.setMeasure(mi);
    this.setCursor(mi, snap.beat);
    this.paint(snap.active || [], snap.beat);
  }

  systemOfMeasure(mi) {
    return this.measureSystem.has(mi) ? this.measureSystem.get(mi) : 0;
  }

  debugLayout() {
    const s = this.systems[0];
    if (!s || !s.svg) return null;
    const staves = Array.from(s.svg.querySelectorAll(".vf-stave")).map((el) => {
      const b = el.getBBox();
      return { x: Math.round(b.x), y: +b.y.toFixed(1), w: Math.round(b.width), h: +b.height.toFixed(1) };
    });
    return {
      rules: {
        StaffDistance: s.osmd.rules ? s.osmd.rules.StaffDistance : null,
        BetweenStaffDistance: s.osmd.rules ? s.osmd.rules.BetweenStaffDistance : null,
      },
      staves,
      systemTop: s.top,
      systemBottom: s.bottom,
      offsetY: s.offsetY,
      scale: s.scale,
      svgW: s.svg.getAttribute("width"),
      svgH: s.svg.getAttribute("height"),
    };
  }
}
