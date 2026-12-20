"""可选的 Kontakt 离线合奏验收。不会打开声卡或改写任何预设。"""
import json
import os
from pathlib import Path
import sys
import time

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "scripts"))
from vst_ensemble import Ensemble
from vst_loader import load_instrument, apply_state
import numpy as np

out = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
null = os.open(os.devnull, os.O_WRONLY)
os.dup2(null, 1)
os.dup2(null, 2)

directory = root / "data/vst-presets/kontakt8/captured"
plugin_path = Path(r"C:\Program Files\Common Files\VST3\Kontakt 8.vst3")
loads = []


def log(*args):
    print(*args, file=out, flush=True)


def load(spec):
    loads.append(spec["partId"])
    start = time.perf_counter()
    pl = load_instrument("kontakt8", str(plugin_path))
    created = time.perf_counter()
    raw = (directory / spec["file"]).read_bytes()
    read = time.perf_counter()
    apply_state(pl, raw)
    done = time.perf_counter()
    log(spec["partId"], spec["presetId"], {
        "createSec": round(created - start, 4),
        "readSec": round(read - created, 4),
        "applySec": round(done - read, 4),
        "totalSec": round(done - start, 4),
    })
    return pl


def check_playback(engine, specs, token, *, together):
    def dispatch(rows):
        return engine.dispatch(dict(token=token, events=rows))

    # 复用实例时清除历史峰值，避免用上一轮的发声记录误判本轮通过。
    initial_attacks = {key: v.attacks for key, v in engine.parts.items()}
    for voice in engine.parts.values():
        voice.peak = 0
    first_sound = {}
    start = time.perf_counter()
    frames = []
    # 首载立即同时触发三路。复载沿用原验收的三个错开音头，记录相对起音块。
    starts = (0, 0, 0) if together else (0, 40, 80)
    for k in range(200):
        events = [
            dict(partId=spec["partId"], data=[144 + spec["channel"], 60 + 4*i, 102])
            for i, spec in enumerate(specs) if k == starts[i]
        ]
        if events:
            accepted = dispatch(events)
            assert accepted == len(events)
        frames.append(engine.mix())
        assert not engine.last_error, engine.last_error
        for i, spec in enumerate(specs):
            key = spec["partId"]
            if k >= starts[i] and engine.parts[key].peak > 0.0001:
                first_sound.setdefault(key, k - starts[i])
    log(token, "playback seconds", len(frames)*engine.block/engine.rate,
        "processing seconds", round(time.perf_counter()-start, 4), "firstSoundBlock", first_sound)
    log(engine.status())
    assert first_sound.keys() == engine.parts.keys(), first_sound
    assert all(v.attacks == initial_attacks[key] + 1 for key, v in engine.parts.items())
    assert all(np.isfinite(v.peak) and v.peak > 0.0001 for v in engine.parts.values())
    assert np.isfinite(frames).all() and np.max(np.abs(frames)) > 0.0001
    assert len({id(v.plugin) for v in engine.parts.values()}) == 3

    dispatch([dict(partId="P9", stop=True)])
    engine.mix()
    assert [len(v.held) for v in engine.parts.values()] == [1, 0, 1]
    engine.stop()
    paused = engine.mix()
    log(token, "paused", float(np.max(np.abs(paused))))
    assert not np.any(paused) and not np.any(engine.mix())
    assert not engine.last_error, engine.last_error
    assert all(not v.held and not v.pending and not v.pedal and not v.tail for v in engine.parts.values())


def main():
    presets = json.loads((directory / "index.json").read_text(encoding="utf8"))["presets"]
    specs = []
    for key, ch, name in [("P1", 0, "Piano Uno"), ("P9", 7, "Luminous Choir"), ("P12", 11, "Sordino Violins")]:
        item = next(p for p in presets if p["name"] == name)
        specs.append(dict(partId=key, channel=ch, presetId=name, volume=0.8, file=item["stateFile"]))
    engine = Ensemble(load, 44100, 512)
    original = {}
    for token in ("preview", "reuse"):
        before = len(loads)
        start = time.perf_counter()
        status = engine.configure(token, specs, 0.75)
        # 只按加载次数和实例身份验收，墙钟耗时受机器负载、缓存和采样磁盘影响。
        log(token, "loadCount", len(loads)-before, "configureSec", round(time.perf_counter()-start, 6),
            "reportedSec", status["elapsedSec"])
        if token == "preview":
            assert sorted(loads) == sorted(s["partId"] for s in specs)
            original = {key: v.plugin for key, v in engine.parts.items()}
        else:
            assert len(loads) == before
            assert all(engine.parts[key].plugin is pl for key, pl in original.items())
            for _ in range(15):
                engine.mix()
        check_playback(engine, specs, token, together=token == "preview")
    log("PASS")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        import traceback
        traceback.print_exc(file=out)
        sys.exit(1)
