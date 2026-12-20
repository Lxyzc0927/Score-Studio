"""按乐谱声部管理 VST3 实例。所有插件的载入和渲染均由宿主主线程完成。"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

import numpy as np


@dataclass
class PartVoice:
    part: str
    channel: int
    preset: str
    plugin: Any
    gain: float = 1.0
    pending: list = field(default_factory=list)
    held: dict = field(default_factory=dict)
    pedal: bool = False
    tail: int = 0
    peak: float = 0.0
    attacks: int = 0
    dirty: bool = False
    reset_events: list = field(default_factory=list)
    trim_db: float = 0.0
    previous_gain: float | None = None

    def stop(self) -> None:
        self.pending.clear()
        # 尚未送入插件的音符只需撤销。重复停止时保留已排好的清音，避免重新打开空闲插件。
        if self.dirty and not self.reset_events:
            for note in self.held:
                self.reset_events.append((bytes([0x80, note, 0]), 0.0))
            self.reset_events.extend((bytes(data), 0.0) for data in (
                [0xB0, 64, 0], [0xB0, 123, 0], [0xB0, 120, 0], [0xE0, 0, 64]
            ))
        self.held.clear()
        self.pedal = False
        self.tail = 0
        self.previous_gain = None

    def receive(self, data: list[int]) -> bool:
        status, key, value = data
        if status & 15 != self.channel:
            return False
        kind = status & 0xF0
        if kind == 0x90 and value:
            self.held[key] = self.held.get(key, 0) + 1
            self.attacks += 1
        elif kind in (0x80, 0x90):
            count = self.held.get(key, 0)
            if count > 1:
                self.held[key] -= 1
                return True
            self.held.pop(key, None)
        elif kind == 0xB0:
            if key == 64:
                self.pedal = value >= 64
            elif key in (120, 123):
                self.stop()
                return True
        elif kind != 0xE0:
            return False
        # 已经按声部和源通道选中了独立插件。每个单音色插件只在自己的第一通道收音。
        self.pending.append((bytes([kind, key, value]), 0.0))
        return True

    def render(self, count: int, sr: int) -> np.ndarray | None:
        if not (self.reset_events or self.pending or self.held or self.pedal or self.tail):
            self.previous_gain = None
            return None
        events, self.pending = self.pending, []
        reset = bool(self.reset_events)
        has_input = bool(events)
        if has_input and not reset:
            self.dirty = True
            self.tail = sr * 6
        if reset:
            events, self.reset_events = self.reset_events + events, []
        buf = self.plugin(events, duration=count / sr, sample_rate=sr, buffer_size=count,
                          num_channels=2, reset=reset)
        if reset:
            # 只有成功返回才算清音完成。同一块紧接着收到的新音或控制仍需下次复位。
            self.dirty = has_input
            if not self.held:
                return None
        if not self.held and not self.pedal:
            self.tail = max(0, self.tail - count)
        if buf.ndim != 2 or not buf.size:
            return None
        # 用户推子和谱内增益独立。持续音在一个音频块内平滑过渡，定位后的首音直接采用新值。
        level = self.gain * 10.0 ** (self.trim_db / 20.0)
        buf = buf[:2, :count].T
        if self.previous_gain is not None and self.previous_gain != level:
            buf = buf * np.linspace(self.previous_gain, level, len(buf), dtype=np.float32)[:, None]
        else:
            buf = buf * level
        self.previous_gain = level
        pk = float(np.max(np.abs(buf)))
        self.peak = max(self.peak, pk)
        return buf


class Ensemble:
    def __init__(self, loader, rate: int, block: int):
        self.load = loader
        self.rate = rate
        self.block = block
        self.parts: dict[str, PartVoice] = {}
        self.token = ""
        self.master = 0.85
        self.last_error = ""

    def configure(self, token: str, specs: list[dict], gain: float) -> dict:
        # 先载入本次变动，全部成功后再切换，某个音色失败不会拆散原有合奏。
        t0 = time.perf_counter()
        prepared = {}
        for spec in specs:
            key, channel, preset = spec["partId"], spec["channel"], spec["presetId"]
            if key in prepared or not 0 <= channel <= 15:
                raise ValueError("重复的声部编号或无效的 MIDI 通道")
            voice = self.parts.get(key)
            if voice is None or voice.preset != preset or voice.channel != channel:
                voice = PartVoice(key, channel, preset, self.load(spec))
            prepared[key] = voice
        self.stop()
        for spec in specs:
            prepared[spec["partId"]].gain = spec["volume"]
            prepared[spec["partId"]].trim_db = 0.0
        self.parts = prepared
        self.token = token
        self.master = gain
        self.last_error = ""
        return {"elapsedSec": round(time.perf_counter() - t0, 3), **self.status()}

    def stop(self) -> None:
        for voice in self.parts.values():
            voice.stop()

    def dispatch(self, req: dict) -> int:
        if not self.token or req.get("token") != self.token:
            return 0
        sent = 0
        for ev in req.get("events", []):
            key = ev.get("partId")
            if key is None:
                if ev.get("stop"):
                    self.stop()
                if "volume" in ev:
                    self.master = float(ev["volume"])
                continue
            voice = self.parts.get(key)
            if voice is None:
                continue
            if ev.get("stop"):
                voice.stop()
            if "volume" in ev:
                voice.gain = float(ev["volume"])
            if "trimDb" in ev:
                voice.trim_db = min(18.0, max(-48.0, float(ev["trimDb"])))
            if "data" in ev and voice.receive(ev["data"]):
                sent += 1
        return sent

    def mix(self) -> np.ndarray:
        mixed = np.zeros((self.block, 2), dtype=np.float32)
        for voice in self.parts.values():
            try:
                buf = voice.render(self.block, self.rate)
                if buf is not None:
                    mixed[:len(buf)] += buf
            except Exception as exc:
                voice.held.clear()
                voice.pedal = False
                voice.tail = 0
                self.last_error = f"{voice.part}: {exc}"
        # 各轨相加后统一留出余量，正常音量不着色，仅对接近满幅的瞬态软限幅。
        mixed *= self.master * 0.78
        np.nan_to_num(mixed, copy=False)
        hot = np.abs(mixed) > 0.84
        if hot.any():
            mixed[hot] = np.sign(mixed[hot]) * (0.84 + 0.14 * np.tanh((np.abs(mixed[hot]) - 0.84) / 0.14))
        return mixed

    def status(self) -> dict:
        return {"parts": [{"partId": v.part, "channel": v.channel, "presetId": v.preset,
                           "volume": v.gain, "trimDb": v.trim_db, "peak": round(v.peak, 6), "attacks": v.attacks,
                           "held": sorted(v.held), "pedal": v.pedal} for v in self.parts.values()],
                "lastError": self.last_error, "gain": self.master}
