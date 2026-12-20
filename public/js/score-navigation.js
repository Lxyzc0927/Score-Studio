// 横拖谱面切换谱行，点按谱面或拖动红线定位。所有像素均先换回舞台坐标。
export function timeAtScoreX(view, transport, si, x, allowEnd = false) {
  const pos = view.positionAtX(si, x);
  if (!pos || pos.mi >= transport.starts.length) return null;
  const { mi, beat } = pos;
  // 谱行末尾不可误切到下一行，曲末还要避开播放按钮的自动回到开头区间。
  const end = allowEnd ? transport.total :
    Math.min((transport.starts[mi + 1] ?? Infinity) - 0.001, transport.total - 0.06);
  return Math.max(transport.starts[mi], Math.min(end, transport.timeAtBeat(mi, beat)));
}

// 循环可能跨越多行，只给当前谱行中实际可见的区间着色。
export function visibleScoreRange(view, transport, start, end) {
  const sys = view.systems[view.currentSi];
  if (!sys || start == null || end == null || end <= start) return null;
  const first = sys.firstMeasure;
  const next = view.systems[sys.si + 1]?.firstMeasure ?? transport.starts.length;
  const from = transport.starts[first], to = transport.starts[next] ?? transport.total;
  if (end <= from || start >= to) return null;
  const xAt = (t) => {
    const mi = transport.measureAt(t);
    return view.cursorX(mi, transport.beatAt(mi, t));
  };
  const left = start < from ? sys.measures.get(first)?.left : xAt(start);
  const right = end >= to ? sys.measures.get(next - 1)?.right : xAt(end);
  if (!(right > left)) return null;
  return {
    left: sys.offsetX + left * sys.scale, width: (right - left) * sys.scale,
    hasStart: start >= from, hasEnd: end <= to,
  };
}

export function setupScoreNavigation({ view, transport, rangeEl, showPosition, fmtTime }) {
  const { viewport, sheet, overlay, cursorEl } = view;
  const win = viewport.ownerDocument.defaultView;
  let drag = null;
  let lastSystem, lastStart, lastEnd;

  function preciseTime(t) {
    const cs = Math.max(0, Math.round(t * 100));
    return `${fmtTime(cs / 100)}.${String(cs % 100).padStart(2, "0")}`;
  }

  function updateRange() {
    let start = transport.loopA, end = transport.loopB;
    if (drag?.mode === "range") {
      start = Math.min(drag.a, drag.b);
      end = Math.max(drag.a, drag.b);
    }
    const system = view.systems[view.currentSi];
    if (system === lastSystem && start === lastStart && end === lastEnd) return;
    lastSystem = system;
    lastStart = start;
    lastEnd = end;
    const range = visibleScoreRange(view, transport, start, end);
    rangeEl.hidden = !range;
    if (!range) return;
    rangeEl.style.left = `${range.left}px`;
    rangeEl.style.width = `${range.width}px`;
    rangeEl.style.top = view.tint.style.top;
    rangeEl.style.height = view.tint.style.height;
    rangeEl.classList.toggle("has-start", range.hasStart);
    rangeEl.classList.toggle("has-end", range.hasEnd);
  }

  function pointerTime(clientX, allowEnd = false) {
    const x = (clientX - drag.left - drag.offset) / drag.zoom;
    return timeAtScoreX(view, transport, drag.si, x, allowEnd);
  }

  function seekToPointer(clientX) {
    const t = pointerTime(clientX);
    if (t == null) return;
    if (t !== transport.t) transport.seek(t);
    const { measureNo, beat } = transport.current;
    showPosition(`第 ${measureNo} 小节 · 第 ${Math.floor(beat + 1e-6) + 1} 拍 · ${preciseTime(t)}`);
  }

  function positionDrag(clientX) {
    if (drag.mode === "scrub") return seekToPointer(clientX);
    drag.b = pointerTime(clientX, true);
    if (drag.si !== view.currentSi) transport.seek(transport.starts[view.systems[drag.si].firstMeasure]);
    updateRange();
    const a = Math.min(drag.a, drag.b), b = Math.max(drag.a, drag.b);
    showPosition(`A ${preciseTime(a)} · B ${preciseTime(b)} · ${(b - a).toFixed(2)} 秒`);
  }

  // 留出整行的可选范围，只有拖出左右边缘并停留才连续翻行。
  function trackEdge(clientX) {
    const d = drag;
    d.clientX = clientX;
    const x = (clientX - d.left) / d.zoom;
    const dir = x < 0 ? -1 : x > d.width ? 1 : 0;
    if (dir === d.edge) return;
    clearTimeout(d.timer);
    d.edge = dir;
    if (!dir) return;
    function turn() {
      if (drag !== d || !view.systems[d.si + dir]) return;
      d.si += dir;
      positionDrag(d.clientX);
      if (view.systems[d.si + dir]) d.timer = setTimeout(turn, 750);
    }
    if (view.systems[d.si + dir]) d.timer = setTimeout(turn, 550);
  }

  function hideNeighbor() {
    const div = drag.neighbor?.div;
    if (!div) return;
    div.style.display = "none";
    div.style.visibility = "hidden";
    div.style.translate = "";
    drag.neighbor = null;
  }

  function pan(dx) {
    const dir = -Math.sign(dx);
    const next = dir ? view.systems[drag.si + dir] : null;
    const width = drag.width + 24;
    if (next !== drag.neighbor) {
      hideNeighbor();
      if (next) {
        // 直接使用已排好的相邻谱行，保留各自的缩放和居中变换。
        drag.neighbor = next;
        next.div.style.translate = `${dir * width}px`;
        next.div.style.display = "block";
        next.div.style.visibility = "visible";
      }
    }
    const shift = next ? Math.max(-width, Math.min(width, dx)) : Math.sign(dx) * Math.min(32, Math.abs(dx) / 4);
    sheet.style.translate = overlay.style.translate = `${shift}px`;
    drag.target = next && Math.abs(dx) >= 60 ? next : null;
    if (drag.target) {
      const end = view.systems[next.si + 1]?.firstMeasure ?? transport.starts.length;
      const start = next.firstMeasure + 1;
      showPosition(`第 ${start === end ? start : start + "–" + end} 小节 · ${fmtTime(transport.starts[next.firstMeasure])}`);
    } else {
      showPosition(next || !dir ? "左右拖动切换谱行" : dir > 0 ? "已到最后一行" : "已到第一行");
    }
  }

  function move(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = (e.clientX - drag.x) / drag.zoom;
    const dy = (e.clientY - drag.y) / drag.zoom;
    if (drag.mode === "pending") {
      if (Math.max(Math.abs(dx), Math.abs(dy)) * drag.zoom < 5) return;
      drag.mode = Math.abs(dy) > Math.abs(dx) ? "scroll" : "pan";
      if (drag.mode === "pan") {
        // 按下后停留片刻再拖时，演奏可能已经进入了下一行。
        drag.si = view.currentSi;
        if (transport.playing) transport.pause();
        viewport.classList.add("is-panning");
      }
    }
    if (drag.mode === "range" || drag.mode === "scrub") {
      positionDrag(e.clientX);
      trackEdge(e.clientX);
    }
    if (drag.mode === "pan") pan(dx);
    if (drag.mode === "scroll" && e.pointerType !== "touch") viewport.scrollTop = drag.scrollTop - dy;
  }

  function finish(commit, resume = true) {
    if (!drag) return;
    const d = drag;
    clearTimeout(d.timer);
    hideNeighbor();
    drag = null;
    sheet.style.translate = overlay.style.translate = "";
    viewport.classList.remove("is-panning", "is-scrubbing", "is-selecting");
    if (viewport.hasPointerCapture(d.id)) viewport.releasePointerCapture(d.id);
    showPosition(null);
    if (d.mode === "scroll") {
      if (!commit && d.pointerType !== "touch") viewport.scrollTop = d.scrollTop;
      return;
    }

    if (d.mode === "range") {
      if (!commit || !transport.setLoopRange(d.a, d.b)) transport.seek(d.time);
    } else if (!commit) {
      if (d.mode === "scrub") transport.seek(d.time);
    } else {
      if (d.target) transport.seek(transport.starts[d.target.firstMeasure]);
      if (d.mode === "scrub" || d.target || d.mode === "pending") {
        // 主动选到循环段以外时，从新落点继续，避免下一帧被旧循环拉回。
        if (transport.loopA != null && (transport.t < transport.loopA || transport.t >= transport.loopB)) {
          transport.toggleLoop();
        }
      }
    }
    updateRange();
    if (resume && d.playing && !transport.playing) transport.play();
  }

  viewport.addEventListener("pointerdown", (e) => {
    if (drag || !e.isPrimary || e.button !== 0 || !viewport.classList.contains("is-seekable")) return;
    if (e.target.closest(".score-empty, button, input, a")) return;
    const rect = sheet.getBoundingClientRect();
    if (!rect.width || !view.systems[view.currentSi]?.measures.size) return;
    const zoom = rect.width / sheet.offsetWidth;
    if (e.clientX >= viewport.getBoundingClientRect().left + viewport.clientWidth * zoom) return;
    const scrub = !e.shiftKey && cursorEl.contains(e.target);
    const line = cursorEl.getBoundingClientRect();
    drag = {
      id: e.pointerId, pointerType: e.pointerType, x: e.clientX, y: e.clientY,
      left: rect.left, width: sheet.offsetWidth, zoom,
      offset: scrub ? e.clientX - (line.left + line.width / 2) : 0,
      si: view.currentSi, scrollTop: viewport.scrollTop,
      time: transport.t, playing: transport.playing, mode: e.shiftKey ? "range" : scrub ? "scrub" : "pending",
    };
    viewport.setPointerCapture(e.pointerId);
    if (drag.mode === "range") {
      drag.a = drag.b = pointerTime(e.clientX, true);
      if (drag.playing) transport.pause();
      viewport.classList.add("is-selecting");
    } else if (scrub) {
      if (drag.playing) transport.pause();
      viewport.classList.add("is-scrubbing");
    }
  });
  viewport.addEventListener("pointermove", move);
  viewport.addEventListener("pointerup", (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    if (drag.mode === "pending" || drag.clientX != null || e.clientX !== drag.x || e.clientY !== drag.y) move(e);
    if (drag.mode === "pending") seekToPointer(e.clientX);
    finish(true);
  });
  for (const event of ["pointercancel", "lostpointercapture"]) {
    viewport.addEventListener(event, (e) => {
      if (drag?.id === e.pointerId) finish(false);
    });
  }
  win.addEventListener("keydown", (e) => {
    if (!drag || e.key === "Shift") return;
    if (e.key === "Escape") e.preventDefault();
    finish(false);
  });
  win.addEventListener("blur", () => finish(false));
  win.addEventListener("resize", () => finish(false));
  return { updateRange, cancel: () => finish(false, false) };
}
