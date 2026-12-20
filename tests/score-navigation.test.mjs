import test from "node:test";
import assert from "node:assert/strict";
import { ScoreView } from "../public/js/score-view.js";
import { Transport } from "../public/js/transport.js";
import { setupScoreNavigation, timeAtScoreX, visibleScoreRange } from "../public/js/score-navigation.js";

function fixture() {
  const view = new ScoreView({});
  const bars = [
    { mi: 0, left: 0, right: 400 },
    { mi: 1, left: 400, right: 800 },
    { mi: 2, left: 10, right: 610 },
  ];
  view.systems = [
    { si: 0, firstMeasure: 0, offsetX: 30, scale: 0.75, measures: new Map([[0, bars[0]], [1, bars[1]]]) },
    { si: 1, firstMeasure: 2, offsetX: 0, scale: 1, measures: new Map([[2, bars[2]]]) },
  ];
  view.currentSi = 0;
  // 包含谱号占位、密集十六分音符、渐慢和整小节休止。
  const points = [
    [[0, 90], [0.25, 115], [0.5, 140], [2, 300], [4, 400]],
    [[0, 420], [1.5, 570], [2.5, 660], [3, 710], [4, 800]],
    [[0, 310], [4, 610]],
  ];
  points.forEach((pts, mi) => view.beats.set(mi, pts.map(([beat, x]) => ({ beat, x }))));
  const played = [];
  const audio = {
    allNotesOff() {}, resume() {}, setPedal() {},
    ensure: () => ({ currentTime: 0 }),
    noteOn: (pitch) => played.push(pitch),
  };
  const transport = new Transport({ view, audio, timing: {
    total: 8.8,
    measureStarts: [0, 2, 6.8], measureDurations: [2, 4.8, 2], measureBeats: [4, 4, 4],
    beatTimes: { 1: [[0, 0], [1.5, 1.5], [3, 3.3], [4, 4.8]] },
    notes: [{ m: 1, b: 0, d: 0.25, p: 60 }, { m: 1, b: 0.25, d: 0.25, p: 64 }],
  } });
  return { view, transport, played };
}

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} ≠ ${expected}`);
}

test("按排版位置反推拍位，适配变宽小节、缩放、谱号和符头吸附", () => {
  const { view, transport } = fixture();
  for (const sys of view.systems) {
    for (const mi of sys.measures.keys()) {
      for (const { beat } of view.beats.get(mi).slice(0, -1)) {
        const x = sys.offsetX + view.cursorX(mi, beat) * sys.scale;
        assert.deepEqual(view.positionAtX(sys.si, x + 3), { mi, beat });
        close(timeAtScoreX(view, transport, sys.si, x), transport.timeAtBeat(mi, beat));
      }
    }
  }
  assert.deepEqual(view.positionAtX(0, -20), { mi: 0, beat: 0 });
  assert.deepEqual(view.positionAtX(0, 330), { mi: 1, beat: 0 });
  assert.equal(view.positionAtX(0, NaN), null);
  assert.equal(timeAtScoreX(view, transport, 2, 300), null);
});

test("符头之间连续定位，渐慢段按实际速度而非整小节平均速度换算", () => {
  const { view, transport } = fixture();
  const x = 30 + 0.75 * 615;
  assert.deepEqual(view.positionAtX(0, x), { mi: 1, beat: 2 });
  close(timeAtScoreX(view, transport, 0, x), 4.1);
  close(timeAtScoreX(view, transport, 0, 30 + 0.75 * 660), 4.7);
  close(timeAtScoreX(view, transport, 1, 460), 7.8);
});

test("越过谱行边界时红线留在本行，拖到曲尾再播放不会自动跳回曲首", () => {
  const { view, transport } = fixture();
  const firstEnd = timeAtScoreX(view, transport, 0, 1000);
  assert.equal(transport.measureAt(firstEnd), 1);
  close(timeAtScoreX(view, transport, 0, 1000, true), 6.8);
  const last = timeAtScoreX(view, transport, 1, 1000);
  assert.ok(last > 8.7 && last < 8.75);
  transport.seek(last);
  transport.play();
  close(transport.t, last);
  close(timeAtScoreX(view, transport, 1, 1000, true), transport.total);
});

test("跨行循环只绘制当前行覆盖的区间，A、B 标签各出现一次", () => {
  const { view, transport } = fixture();
  assert.equal(visibleScoreRange(view, transport, null, null), null);
  const range = visibleScoreRange(view, transport, 1, 7.8);
  assert.deepEqual(range, { left: 255, width: 375, hasStart: true, hasEnd: false });
  view.currentSi = 1;
  assert.equal(visibleScoreRange(view, transport, 1, 6.8), null);
  const tail = visibleScoreRange(view, transport, 1, 7.8);
  assert.equal(tail.hasStart, false);
  assert.equal(tail.hasEnd, true);
  close(tail.left, 10);
  close(tail.width, 450);
});

test("反向拖选从较早的起点循环，预排不越过 B 点，空选区保留原循环", () => {
  const { transport, played } = fixture();
  assert.ok(transport.setLoopRange(0.125, 0));
  assert.equal(transport.playing, false);
  assert.equal(transport.t, 0);
  assert.equal(transport.setLoopRange(1, 1), false);
  assert.equal(transport.setLoopRange(Infinity, 0), false);
  assert.deepEqual([transport.loopA, transport.loopB], [0, 0.125]);
  transport.play();
  transport.tick(0.02);
  assert.deepEqual(played, [60]);
  transport.tick(0.11);
  close(transport.t, 0);
  assert.deepEqual(played, [60, 60]);
  transport.toggleLoop();
  assert.deepEqual([transport.loopA, transport.loopB], [null, null]);
  transport.tick(0.01);
  assert.deepEqual(played, [60, 60, 64]);
});

// 用两倍舞台缩放和非零左边距模拟浏览器，覆盖指针捕获、偏移换算及播放状态。
function gestures() {
  const { view, transport } = fixture();
  const win = new EventTarget();
  const classes = new Set(["is-seekable"]);
  let captured = null, onLine = false;
  const viewport = Object.assign(new EventTarget(), {
    ownerDocument: { defaultView: win }, clientWidth: 800, scrollTop: 0,
    closest: () => null, getBoundingClientRect: () => ({ left: 50 }),
    classList: {
      add: (name) => classes.add(name), contains: (name) => classes.has(name),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
    },
    setPointerCapture(id) { captured = id; },
    hasPointerCapture(id) { return id === captured; },
    releasePointerCapture() { captured = null; },
  });
  const screenX = (x) => 50 + x * 2;
  view.viewport = viewport;
  view.sheet = { style: {}, offsetWidth: 800, getBoundingClientRect: () => ({ left: 50, width: 1600 }) };
  view.overlay = { style: {} };
  view.tint = { style: { top: "10px", height: "200px" } };
  view.cursorEl = {
    contains: () => onLine,
    getBoundingClientRect: () => ({ left: screenX(97.5) - 22, width: 44 }),
  };
  for (const sys of view.systems) sys.div = { style: {} };
  const rangeEl = { style: {}, classList: { toggle() {} } };
  transport.onFrame = (snap) => { view.currentSi = snap.mi === 2 ? 1 : 0; };
  const nav = setupScoreNavigation({ view, transport, rangeEl, showPosition() {}, fmtTime: String });
  const pointer = (type, x, options = {}) => {
    onLine = Boolean(options.line);
    viewport.dispatchEvent(Object.assign(new Event(type), {
      pointerId: 1, isPrimary: true, button: 0, clientX: screenX(x), clientY: 100, ...options,
    }));
  };
  const escape = () => win.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  return { view, transport, viewport, pointer, escape, nav, rangeEl };
}

test("红线拖动保留按下时的偏移，移动时暂停，放开继续，取消和切谱恢复原位置", () => {
  const { transport: t, viewport, pointer, escape, nav } = gestures();
  t.seek(0);
  t.play();
  pointer("pointerdown", 104.5, { line: true });
  pointer("pointermove", 532);
  close(t.t, 4.7);
  assert.ok(!t.playing && viewport.hasPointerCapture(1));
  pointer("pointerup", 532);
  assert.ok(t.playing && !viewport.hasPointerCapture(1));
  for (const cancel of [escape, () => pointer("pointercancel", 300), nav.cancel]) {
    pointer("pointerdown", 97.5, { line: true });
    pointer("pointermove", 255);
    close(t.t, 1);
    cancel();
    close(t.t, 4.7);
    assert.equal(t.playing, cancel !== nav.cancel);
    assert.ok(!viewport.hasPointerCapture(1));
  }
});

test("区分点按、翻行、纵向滚动和拖选，松手后清理相邻谱行和选区", () => {
  const { view, transport: t, viewport, pointer, rangeEl } = gestures();
  pointer("pointerdown", 255);
  pointer("pointerup", 255);
  close(t.t, 1);
  pointer("pointerdown", 255);
  pointer("pointermove", 256, { clientY: 40 });
  pointer("pointerup", 256, { clientY: 40 });
  assert.equal(viewport.scrollTop, 30);
  close(t.t, 1);
  pointer("pointerdown", 525, { shiftKey: true });
  pointer("pointermove", 255);
  assert.equal(rangeEl.hidden, false);
  pointer("pointerup", 255);
  close(t.loopA, 1);
  close(t.loopB, 4.7);
  pointer("pointerdown", 510);
  pointer("pointermove", 260);
  assert.equal(view.systems[1].div.style.display, "block");
  pointer("pointerup", 260);
  close(t.t, 6.8);
  assert.equal(t.loopA, null);
  assert.equal(t.playing, false);
  assert.equal(rangeEl.hidden, true);
  assert.equal(view.sheet.style.translate, "");
  assert.equal(view.systems[1].div.style.translate, "");
});
