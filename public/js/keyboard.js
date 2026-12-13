/**
 * 88-key piano (A0 = 21 … C8 = 108). 52 white keys, 36 black.
 * Black-key offsets are intentionally non-uniform, as on a real keyboard.
 * Supports two-tier pressed / sustain-decay states (LH teal / RH rose) AND live mouse/touch audition.
 */
const BLACK_PC = new Set([1, 3, 6, 8, 10]);
const BLACK_OFFSET = { 1: 0.66, 3: 0.77, 6: 0.62, 8: 0.73, 10: 0.79 };
const WHITE_COUNT = 52;
const KEY_W_PCT = 100 / WHITE_COUNT;
const BLACK_W_PCT = KEY_W_PCT * 0.66;

function normalizeHandAttr(hand) {
  if (hand === 2 || hand === "2" || hand === "L" || hand === "lh") return "L";
  return "R";
}

export class Keyboard {
  constructor(root, { onKeyDown, onKeyUp } = {}) {
    this.root = root;
    this.keys = new Map(); // midi -> element
    this.state = new Map(); // midi -> { kind, hand }
    this.onKeyDown = onKeyDown || null;
    this.onKeyUp = onKeyUp || null;
    this._pointerDown = false;
    this._pointerMidi = null;
    this.build();
    this.bindPointerAudition();
  }

  build() {
    const frag = document.createDocumentFragment();
    const whites = [];

    for (let midi = 21; midi <= 108; midi++) {
      const pc = midi % 12;
      if (!BLACK_PC.has(pc)) whites.push(midi);
    }

    whites.forEach((midi, index) => {
      const el = document.createElement("div");
      el.className = "key white";
      el.dataset.midi = String(midi);
      el.style.width = `${KEY_W_PCT}%`;
      el.style.flex = `0 0 ${KEY_W_PCT}%`;
      this.keys.set(midi, el);
      frag.appendChild(el);

      if (pcOf(midi) === 0 && midi >= 24 && midi <= 96) {
        const octave = Math.floor(midi / 12) - 1;
        const label = document.createElement("span");
        label.className = "octave-label";
        label.textContent = `C${octave}`;
        label.style.left = `${(index + 0.5) * KEY_W_PCT}%`;
        this.root.appendChild(label);
      }
    });

    for (let midi = 21; midi <= 108; midi++) {
      const pc = midi % 12;
      if (!BLACK_PC.has(pc)) continue;
      const whiteBefore = whites.filter((w) => w < midi).length;
      const el = document.createElement("div");
      el.className = "key black";
      el.dataset.midi = String(midi);
      el.style.left = `${(whiteBefore - 1 + BLACK_OFFSET[pc]) * KEY_W_PCT}%`;
      el.style.width = `${BLACK_W_PCT}%`;
      this.keys.set(midi, el);
      frag.appendChild(el);
    }

    this.root.appendChild(frag);
    this.root.querySelectorAll(".octave-label").forEach((el) => {
      el.style.pointerEvents = "none";
    });
  }

  bindPointerAudition() {
    const pressKey = (el) => {
      if (!el || !el.dataset || !el.dataset.midi) return;
      const midi = Number(el.dataset.midi);
      if (this._pointerMidi === midi) return;
      releaseKey();
      this._pointerMidi = midi;
      const hand = midi < 60 ? 2 : 1;
      el.classList.add("is-press");
      el.dataset.hand = normalizeHandAttr(hand);
      this.onKeyDown?.(midi, hand);
    };

    const releaseKey = () => {
      if (this._pointerMidi == null) return;
      const midi = this._pointerMidi;
      this._pointerMidi = null;
      const el = this.keys.get(midi);
      if (el) {
        const prev = this.state.get(midi);
        if (!prev || prev.kind === "idle") {
          el.classList.remove("is-press", "is-sustain");
          delete el.dataset.hand;
        }
      }
      this.onKeyUp?.(midi);
    };

    this.root.addEventListener("pointerdown", (e) => {
      const keyEl = e.target.closest(".key");
      if (!keyEl) return;
      this._pointerDown = true;
      pressKey(keyEl);
    });

    this.root.addEventListener("pointermove", (e) => {
      if (!this._pointerDown) return;
      const keyEl = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".key");
      if (keyEl && this.root.contains(keyEl)) {
        pressKey(keyEl);
      }
    });

    window.addEventListener("pointerup", () => {
      if (!this._pointerDown) return;
      this._pointerDown = false;
      releaseKey();
    });
  }

  clear(midi) {
    const el = this.keys.get(midi);
    if (!el) return;
    el.classList.remove("is-press", "is-sustain");
    delete el.dataset.hand;
    this.state.delete(midi);
  }

  clearAll() {
    for (const [midi, el] of this.keys) {
      el.classList.remove("is-press", "is-sustain");
      delete el.dataset.hand;
      this.state.delete(midi);
    }
  }

  setStates(states) {
    // states: Map<midi, { kind: "press"|"sustain", hand: 1|2|"R"|"L" }>
    for (const [midi, el] of this.keys) {
      if (this._pointerMidi === midi) continue;
      const st = states.get(midi);
      const kind = st ? st.kind : "idle";
      const hand = st ? normalizeHandAttr(st.hand) : "0";
      const prev = this.state.get(midi);
      if (prev && prev.kind === kind && prev.hand === hand) continue;
      el.classList.remove("is-press", "is-sustain");
      if (kind === "press") el.classList.add("is-press");
      else if (kind === "sustain") el.classList.add("is-sustain");
      if (st) el.dataset.hand = hand;
      else delete el.dataset.hand;
      this.state.set(midi, { kind, hand });
    }
  }

  flash(midi, hand = 1) {
    const el = this.keys.get(midi);
    if (!el) return;
    el.classList.add("is-press");
    el.dataset.hand = normalizeHandAttr(hand);
    clearTimeout(el._flashTimer);
    el._flashTimer = setTimeout(() => {
      el.classList.remove("is-press");
      delete el.dataset.hand;
      this.state.delete(midi);
    }, 160);
  }
}

function pcOf(midi) {
  return midi % 12;
}
