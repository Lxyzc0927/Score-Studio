# -*- coding: utf-8 -*-
"""
Astra Score Studio — 本地无头 VST3 实时音频宿主服务（免开 FL Studio 直驱 Kontakt 8 / Ample Guitar / Ample Bass）

架构亮点（零跨线程死锁 / 零音频爆音）：
- 单线程所有权（Single-Owner VST Thread）：所有 pedalboard / VST3 调用（load_plugin、raw_state 切换、
  plugin() 音频块渲染、show_editor）全部在主线程串行执行，彻底杜绝 Windows COM / JUCE / Kontakt 8 跨线程死锁。
- 独立 stdin 接收线程 + 无锁音频输出环形队列（audio_queue maxsize=4）：
  sounddevice.OutputStream 回调仅从队列取出已渲染好的 (512, 2) float32 块拷贝到声卡，耗时 <0.05ms，绝不阻塞声卡线程。
- stdout(FD 1) 在加载任何 C++ VST3 DLL 之前重定向隔离，确保 JSON-RPC 协议通道绝对纯净。
"""

from __future__ import annotations

import collections
import json
import os
import queue
import re
import struct
import sys
import threading
import time
from pathlib import Path
from typing import Any

# 在加载任何 C++ VST3 DLL 之前隔离 FD 1，避免插件 DLL（如 Ample Sound）向 C stdout 打印杂项日志污染 JSON-RPC
_RPC_FD = os.dup(1)
os.dup2(2, 1)
_RPC_OUT = os.fdopen(_RPC_FD, "w", encoding="utf-8", buffering=1)

import numpy as np
from vst_ensemble import Ensemble

try:
    import sounddevice as sd
    from vst_loader import apply_state, load_instrument
except Exception as import_err:
    _RPC_OUT.write(
        json.dumps(
            {
                "event": "fatal",
                "error": f"缺少 Python VST3 运行依赖（pedalboard / sounddevice）: {import_err}",
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    _RPC_OUT.flush()
    sys.exit(2)


SAMPLE_RATE = 44100
BLOCK_SIZE = 512  # ~11.6 ms 每块
AUDIO_QUEUE_MAX = 4  # ~46 ms 缓冲，平滑零爆音
JUCE_ALPH = ".ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+"
JUCE_REV = {c: i for i, c in enumerate(JUCE_ALPH)}

DEFAULT_PLUGIN_PATHS = {
    "kontakt8": r"C:\Program Files\Common Files\VST3\Kontakt 8.vst3",
    "agml": r"C:\Program Files\Common Files\VST3\AGML.vst3\Contents\x86_64-win\AGML.vst3",
    "abpl": r"C:\Program Files\Common Files\VST3\ABPL.vst3\Contents\x86_64-win\ABPL.vst3",
}


def juce_b64_encode(b: bytes) -> str:
    """将字节流编码为 JUCE MemoryBlock::toBase64Encoding 格式。"""
    n = len(b)
    chars: list[str] = []
    for i in range(0, n, 3):
        rem = n - i
        b0 = b[i]
        b1 = b[i + 1] if rem > 1 else 0
        b2 = b[i + 2] if rem > 2 else 0
        chars.append(JUCE_ALPH[b0 & 0x3F])
        chars.append(JUCE_ALPH[((b0 >> 6) | (b1 << 2)) & 0x3F])
        if rem > 1:
            chars.append(JUCE_ALPH[((b1 >> 4) | (b2 << 4)) & 0x3F])
        if rem > 2:
            chars.append(JUCE_ALPH[(b2 >> 2) & 0x3F])
    return f"{n}." + "".join(chars)


def juce_b64_decode(s: str) -> bytes:
    """解码 JUCE MemoryBlock::toBase64Encoding 格式。"""
    dot = s.index(".")
    expected_len = int(s[:dot])
    enc = s[dot + 1 :]
    out = bytearray()
    i = 0
    n = len(enc)
    while i < n:
        v = 0
        for shift in range(4):
            if i < n:
                ch = enc[i]
                i += 1
                v |= (JUCE_REV.get(ch, 0) & 63) << (shift * 6)
        out.append(v & 0xFF)
        out.append((v >> 8) & 0xFF)
        out.append((v >> 16) & 0xFF)
    return bytes(out[:expected_len])


def patch_ample_preset_as_vc2(template_vc2: bytes, preset_xml: bytes) -> bytes:
    """将 Ample Sound 官方 XML 预设 (.abplstate / .agmlstate) 封装进 VST3 VC2! 容器以实现 20ms 无头切换。"""
    m = re.search(rb"<IComponent>(.*?)</IComponent>", template_vc2, re.S)
    if not m:
        raise ValueError("Ample 插件初始 raw_state 缺少 <IComponent> 节点")
    comp = juce_b64_decode(m.group(1).decode("ascii"))
    vc2_idx = comp.index(b"VC2!")
    old_xml_len = struct.unpack_from("<I", comp, vc2_idx + 4)[0]
    after_xml_idx = vc2_idx + 8 + old_xml_len
    old_fxb_data_sz = struct.unpack_from(">I", comp, vc2_idx - 4)[0]
    old_ccnk_sz = struct.unpack_from(">I", comp, 20)[0]
    trailer = comp[after_xml_idx:]
    delta = len(preset_xml) - old_xml_len

    new_comp = bytearray()
    new_comp += comp[:20]
    new_comp += struct.pack(">I", old_ccnk_sz + delta)
    new_comp += comp[24 : vc2_idx - 4]
    new_comp += struct.pack(">I", old_fxb_data_sz + delta)
    new_comp += b"VC2!"
    new_comp += struct.pack("<I", len(preset_xml))
    new_comp += preset_xml
    new_comp += trailer

    b64 = juce_b64_encode(bytes(new_comp)).encode("ascii")
    xml_body = template_vc2[8:]
    new_outer_xml = re.sub(
        rb"<IComponent>.*?</IComponent>",
        b"<IComponent>" + b64 + b"</IComponent>",
        xml_body,
        count=1,
        flags=re.S,
    )
    return b"VC2!" + struct.pack("<I", len(new_outer_xml)) + new_outer_xml


def wrap_icomponent_as_vc2(template_vc2: bytes, comp_bytes: bytes) -> bytes:
    """若输入为纯 Kontakt IComponent (hsin...) 状态，封装进 JUCE VC2! <VST3PluginState>；若已是 VC2! 则原样返回。"""
    if comp_bytes[:4] == b"VC2!":
        return comp_bytes
    if comp_bytes.lstrip()[:5] == b"<?xml":
        return patch_ample_preset_as_vc2(template_vc2, comp_bytes)
    if template_vc2[:4] != b"VC2!":
        raise ValueError("插件初始 raw_state 不是有效的 VC2! 容器")
    xml_len = struct.unpack_from("<I", template_vc2, 4)[0]
    xml_str = template_vc2[8 : 8 + xml_len].decode("utf-8", "ignore")
    enc = juce_b64_encode(comp_bytes)
    new_xml = re.sub(
        r"<IComponent>[^<]*</IComponent>",
        f"<IComponent>{enc}</IComponent>",
        xml_str,
        count=1,
    )
    xb = new_xml.encode("utf-8") + b"\x00"
    return b"VC2!" + struct.pack("<I", len(xb) - 1) + xb


class VstAudioHost:
    def __init__(self) -> None:
        self.plugins: dict[str, Any] = {}
        self.plugin_templates: dict[str, bytes] = {}
        self.active_plugin_id: str | None = None
        self.active_preset_id: str | None = None
        self.active_state_path: str | None = None
        self.gain: float = 0.85

        self.cmd_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self.midi_queue: collections.deque[bytes] = collections.deque()
        self.active_notes: set[tuple[int, int]] = set()
        self.audio_queue: queue.Queue[np.ndarray] = queue.Queue(maxsize=AUDIO_QUEUE_MAX)

        self.stream: sd.OutputStream | None = None
        self.output_device_name: str = ""
        self.last_peak: float = 0.0
        self.running: bool = True
        self._stdout_lock = threading.Lock()
        self.ensemble = Ensemble(self._load_part, SAMPLE_RATE, BLOCK_SIZE)

    def _load_part(self, spec: dict[str, Any]) -> Any:
        """独立创建每个乐谱声部的插件，同一种乐器也不会共享预设或踏板。"""
        plugin_id = spec["pluginId"]
        self.emit({"event": "loading", "message": f"正在加载 {spec['partId']} · {spec['name']}…"})
        plugin = load_instrument(plugin_id, self._resolve_plugin_path(plugin_id))
        if spec.get("statePath"):
            raw = Path(spec["statePath"]).read_bytes()
            state = raw if raw.startswith(b"VC2!") else wrap_icomponent_as_vc2(plugin.raw_state, raw)
            if plugin_id == "kontakt8":
                apply_state(plugin, state)
            else:
                plugin.raw_state = state
        return plugin

    def _configure_ensemble(self, req: dict[str, Any]) -> dict:
        if req["parts"]:
            self.ensure_stream()
        self._clear_audio_queue()
        res = self.ensemble.configure(req["token"], req["parts"], req["gain"])
        return {**res, "device": self.output_device_name}

    def emit(self, obj: dict[str, Any]) -> None:
        line = json.dumps(obj, ensure_ascii=False)
        with self._stdout_lock:
            _RPC_OUT.write(line + "\n")
            _RPC_OUT.flush()

    def ensure_stream(self) -> None:
        if self.stream is not None and self.stream.active:
            return
        try:
            dev = sd.query_devices(kind="output")
            self.output_device_name = str(dev.get("name", "Default Output"))
        except Exception:
            self.output_device_name = "Default Output"

        def audio_callback(outdata: np.ndarray, frames: int, _time_info: Any, _status: Any) -> None:
            try:
                chunk = self.audio_queue.get_nowait()
                if chunk.shape[0] == frames:
                    outdata[:] = chunk
                else:
                    n = min(frames, chunk.shape[0])
                    outdata[:n] = chunk[:n]
                    if n < frames:
                        outdata[n:] = 0.0
            except queue.Empty:
                outdata.fill(0.0)

        self.stream = sd.OutputStream(
            samplerate=SAMPLE_RATE,
            blocksize=BLOCK_SIZE,
            channels=2,
            dtype="float32",
            callback=audio_callback,
        )
        self.stream.start()

    def _clear_audio_queue(self) -> None:
        while True:
            try:
                self.audio_queue.get_nowait()
            except queue.Empty:
                break

    def _resolve_plugin_path(self, plugin_id: str, custom_path: str | None = None) -> str:
        if custom_path and Path(custom_path).exists():
            return custom_path
        p = DEFAULT_PLUGIN_PATHS.get(plugin_id)
        if p and Path(p).exists():
            return p
        raise FileNotFoundError(f"未找到 VST3 插件文件: {plugin_id} ({custom_path or p})")

    def ensure_plugin_loaded(self, plugin_id: str, custom_path: str | None = None) -> Any:
        if plugin_id in self.plugins:
            return self.plugins[plugin_id]
        path_str = self._resolve_plugin_path(plugin_id, custom_path)
        t0 = time.time()
        self.emit({"event": "loading", "pluginId": plugin_id, "message": f"正在启动本地 VST3 引擎 {plugin_id}…"})
        plugin = load_instrument(plugin_id, path_str)
        tpl = plugin.raw_state
        self.plugins[plugin_id] = plugin
        self.plugin_templates[plugin_id] = tpl
        sys.stderr.write(f"[vst_host] Loaded {plugin_id} in {time.time() - t0:.2f}s\n")
        return plugin

    def enqueue_all_notes_off(self) -> None:
        notes = list(self.active_notes)
        self.active_notes.clear()
        for ch, midi in notes:
            self.midi_queue.append(bytes([0x80 | (ch & 0x0F), midi & 0x7F, 0]))
        for ch in range(16):
            self.midi_queue.append(bytes([0xB0 | ch, 64, 0]))
            self.midi_queue.append(bytes([0xB0 | ch, 123, 0]))

    def _render_one_block(self, plugin: Any) -> np.ndarray:
        msgs: list[tuple[bytes, float]] = []
        while self.midi_queue:
            msgs.append((self.midi_queue.popleft(), 0.0))

        dur = BLOCK_SIZE / float(SAMPLE_RATE)
        buf = plugin(
            msgs,
            duration=dur,
            sample_rate=SAMPLE_RATE,
            buffer_size=BLOCK_SIZE,
            reset=False,
        )
        if buf.ndim == 2:
            if buf.shape[0] >= 2:
                stereo = buf[:2, :BLOCK_SIZE].T
            elif buf.shape[0] == 1:
                mono = buf[0, :BLOCK_SIZE]
                stereo = np.stack([mono, mono], axis=1)
            else:
                stereo = np.zeros((BLOCK_SIZE, 2), dtype=np.float32)
        else:
            stereo = np.zeros((BLOCK_SIZE, 2), dtype=np.float32)

        if stereo.shape[0] < BLOCK_SIZE:
            padded = np.zeros((BLOCK_SIZE, 2), dtype=np.float32)
            padded[: stereo.shape[0], :] = stereo
            stereo = padded

        g = self.gain
        if g <= 0.0001:
            return np.zeros((BLOCK_SIZE, 2), dtype=np.float32)
        scaled = np.clip(stereo * g, -0.98, 0.98).astype(np.float32, copy=False)
        pk = float(np.max(np.abs(scaled)))
        if pk > self.last_peak:
            self.last_peak = pk
        return scaled

    def _cmd_load_plugin(self, req: dict[str, Any]) -> dict[str, Any]:
        plugin_id = str(req.get("pluginId") or "").strip()
        preset_id = str(req.get("presetId") or f"{plugin_id}:default")
        custom_path = req.get("pluginPath")
        t0 = time.time()
        plugin = self.ensure_plugin_loaded(plugin_id, custom_path)
        self.ensure_stream()
        self.enqueue_all_notes_off()
        self.midi_queue.clear()
        self._clear_audio_queue()
        self.active_plugin_id = plugin_id
        self.active_preset_id = preset_id
        self.active_state_path = None
        return {
            "pluginId": plugin_id,
            "presetId": preset_id,
            "pluginName": getattr(plugin, "name", plugin_id),
            "elapsedSec": round(time.time() - t0, 2),
            "device": self.output_device_name,
        }

    def _cmd_load_state(self, req: dict[str, Any]) -> dict[str, Any]:
        plugin_id = str(req.get("pluginId") or "kontakt8").strip()
        state_path_str = str(req.get("statePath") or "").strip()
        preset_id = str(req.get("presetId") or "").strip()
        custom_path = req.get("pluginPath")

        state_path = Path(state_path_str)
        if not state_path.is_file():
            raise FileNotFoundError(f"预设状态文件不存在: {state_path}")

        t0 = time.time()
        plugin = self.ensure_plugin_loaded(plugin_id, custom_path)
        raw_bytes = state_path.read_bytes()
        vc2_bytes = wrap_icomponent_as_vc2(self.plugin_templates[plugin_id], raw_bytes)

        self.ensure_stream()
        if (
            self.active_plugin_id == plugin_id
            and self.active_state_path == str(state_path)
            and not req.get("force")
        ):
            self.active_preset_id = preset_id or self.active_preset_id
            return {
                "pluginId": plugin_id,
                "presetId": self.active_preset_id,
                "reused": True,
                "elapsedSec": 0.0,
                "device": self.output_device_name,
            }

        self.enqueue_all_notes_off()
        self.midi_queue.clear()
        self._clear_audio_queue()
        is_ample = plugin_id in ("agml", "abpl")
        if is_ample:
            # Ample Sound XML 预设切换仅需 ~20ms，无需停流重启
            sys.stderr.write(f"[vst_host] switching {plugin_id} -> {preset_id} ({len(vc2_bytes)}B)...\n")
            plugin.raw_state = vc2_bytes
            sys.stderr.write(f"[vst_host] {plugin_id} preset applied in {time.time() - t0:.2f}s!\n")
            self.active_plugin_id = plugin_id
            self.active_preset_id = preset_id
            self.active_state_path = str(state_path)
            return {
                "pluginId": plugin_id,
                "presetId": preset_id,
                "reused": False,
                "elapsedSec": round(time.time() - t0, 2),
                "device": self.output_device_name,
            }

        # 切换重型 Kontakt 状态前短暂暂停声卡流，并执行一次 reset=True 释放 JUCE processing 会话
        was_streaming = bool(self.stream is not None and self.stream.active)
        if was_streaming:
            try:
                self.stream.stop()
            except Exception:
                pass
        sys.stderr.write(f"[vst_host] switching {plugin_id} -> {preset_id} (reset flush)...\n")
        try:
            _ = plugin(
                [(bytes([0xB0, 64, 0]), 0.0), (bytes([0xB0, 123, 0]), 0.0)],
                duration=64 / float(SAMPLE_RATE),
                sample_rate=SAMPLE_RATE,
                buffer_size=64,
                reset=True,
            )
        except Exception:
            pass
        sys.stderr.write(f"[vst_host] applying raw_state ({len(vc2_bytes)}B)...\n")
        try:
            apply_state(plugin, vc2_bytes)
            sys.stderr.write(f"[vst_host] raw_state applied in {time.time() - t0:.2f}s!\n")
        finally:
            if was_streaming:
                try:
                    self.stream.start()
                except Exception:
                    pass
        self.active_plugin_id = plugin_id
        self.active_preset_id = preset_id
        self.active_state_path = str(state_path)
        time.sleep(0.15)
        return {
            "pluginId": plugin_id,
            "presetId": preset_id,
            "reused": False,
            "elapsedSec": round(time.time() - t0, 2),
            "device": self.output_device_name,
        }

    def _cmd_midi(self, req: dict[str, Any]) -> dict[str, Any]:
        events = req.get("events") or []
        sent = 0
        collapse = bool(req.get("collapseChannel", True))
        for ev in events:
            if not isinstance(ev, (list, tuple)) or len(ev) < 2:
                continue
            status = int(ev[0]) & 0xFF
            d1 = int(ev[1]) & 0x7F
            d2 = int(ev[2]) & 0x7F if len(ev) >= 3 else 0
            msg_type = status & 0xF0
            ch = status & 0x0F
            if collapse and ch != 9:
                status = msg_type | 0
                ch = 0
            if msg_type == 0x90 and d2 > 0:
                self.active_notes.add((ch, d1))
            elif msg_type == 0x80 or (msg_type == 0x90 and d2 == 0):
                self.active_notes.discard((ch, d1))
            if msg_type in (0xC0, 0xD0):
                self.midi_queue.append(bytes([status, d1]))
            else:
                self.midi_queue.append(bytes([status, d1, d2]))
            sent += 1
        return {"sent": sent}

    def _cmd_test_note(self, req: dict[str, Any]) -> dict[str, Any]:
        pid = self.active_plugin_id
        plugin = self.plugins.get(pid) if pid else None
        if plugin is None:
            raise RuntimeError("尚未激活任何 VST3 音源")
        midi = int(req.get("midi", 60))
        vel = int(req.get("vel", 108))
        dur = max(0.12, min(1.2, float(req.get("duration", 0.42))))
        self.ensure_stream()
        self.last_peak = 0.0
        notes = [midi] if not req.get("chord") else [midi, midi + 4, midi + 7]
        for n in notes:
            self.active_notes.add((0, n & 0x7F))
            self.midi_queue.append(bytes([0x90, n & 0x7F, vel & 0x7F]))

        # 在主线程同步推进音频块直至试音结束，保证实时发声并准确测得峰值
        total_blocks = max(6, int((dur + 0.14) * SAMPLE_RATE / BLOCK_SIZE))
        off_block = max(2, int(dur * SAMPLE_RATE / BLOCK_SIZE))
        for idx in range(total_blocks):
            if idx == off_block:
                for n in notes:
                    self.active_notes.discard((0, n & 0x7F))
                    self.midi_queue.append(bytes([0x80, n & 0x7F, 0]))
            chunk = self._render_one_block(plugin)
            self.audio_queue.put(chunk)

        return {"peak": round(self.last_peak, 4), "pluginId": pid, "presetId": self.active_preset_id}

    def _cmd_open_editor(self, req: dict[str, Any]) -> dict[str, Any]:
        """在主线程打开原生 VST3 插件窗口（免开 FL Studio），用户选好音色关窗后自动保存 raw_state。"""
        plugin_id = str(req.get("pluginId") or "kontakt8").strip()
        save_path_str = str(req.get("savePath") or "").strip()
        preset_id = str(req.get("presetId") or "").strip()
        preset_name = str(req.get("presetName") or "").strip()

        plugin = self.ensure_plugin_loaded(plugin_id)
        self.ensure_stream()
        self.active_plugin_id = plugin_id

        # 先立即回复前端「窗口已弹出」，随后在主线程安全阻塞 show_editor()（JUCE 要求在主/GUI 线程）
        req_id = req.get("id")
        if req_id is not None:
            self.emit({"id": req_id, "ok": True, "opened": True, "pluginId": plugin_id, "presetId": preset_id})
            req["_replied"] = True

        self.emit({"event": "editor_opened", "pluginId": plugin_id, "presetId": preset_id, "presetName": preset_name})
        saved_bytes = 0
        err_msg = ""
        try:
            plugin.show_editor()
            if save_path_str:
                raw = plugin.raw_state
                sp = Path(save_path_str)
                sp.parent.mkdir(parents=True, exist_ok=True)
                sp.write_bytes(raw)
                saved_bytes = len(raw)
                self.active_state_path = str(sp)
                if preset_id:
                    self.active_preset_id = preset_id
        except Exception as ed_err:
            err_msg = str(ed_err)
        finally:
            self.emit(
                {
                    "event": "editor_closed",
                    "pluginId": plugin_id,
                    "presetId": preset_id,
                    "presetName": preset_name,
                    "savePath": save_path_str,
                    "sizeBytes": saved_bytes,
                    "error": err_msg,
                }
            )
        return {"opened": True}

    def _handle_one_command(self, req: dict[str, Any]) -> None:
        req_id = req.get("id")
        cmd = str(req.get("cmd") or "").strip()
        try:
            if cmd == "midi":
                res = self._cmd_midi(req)
                if req_id is not None:
                    self.emit({"id": req_id, "ok": True, **res})
                return
            if cmd == "all_notes_off":
                self.enqueue_all_notes_off()
                if req_id is not None:
                    self.emit({"id": req_id, "ok": True})
                return
            if cmd == "set_volume":
                self.gain = max(0.0, min(1.5, float(req.get("gain", 0.85))))
                if req_id is not None:
                    self.emit({"id": req_id, "ok": True, "gain": self.gain})
                return
            if cmd == "ensemble":
                res = self._configure_ensemble(req)
            elif cmd == "ensemble_events":
                sent = self.ensemble.dispatch(req)
                if any(e.get("stop") and not e.get("partId") for e in req["events"]):
                    self._clear_audio_queue()
                res = {"sent": sent}
            elif cmd == "ensemble_status":
                res = self.ensemble.status()
            elif cmd == "ping":
                res = {
                    "activePlugin": self.active_plugin_id,
                    "activePresetId": self.active_preset_id,
                    "loadedPlugins": sorted(self.plugins.keys()),
                    "device": self.output_device_name,
                    "gain": self.gain,
                }
            elif cmd == "load_plugin":
                res = self._cmd_load_plugin(req)
            elif cmd == "load_state":
                res = self._cmd_load_state(req)
            elif cmd == "test_note":
                res = self._cmd_test_note(req)
            elif cmd == "open_editor":
                res = self._cmd_open_editor(req)
                if req.get("_replied"):
                    return
            elif cmd == "save_current_state":
                pid = str(req.get("pluginId") or self.active_plugin_id or "kontakt8").strip()
                sp = Path(str(req.get("savePath") or ""))
                plugin = self.plugins.get(pid)
                if plugin is None:
                    raise RuntimeError(f"插件 {pid} 尚未加载")
                raw = plugin.raw_state
                sp.parent.mkdir(parents=True, exist_ok=True)
                sp.write_bytes(raw)
                res = {"savedPath": str(sp), "sizeBytes": len(raw)}
            elif cmd == "shutdown":
                self.running = False
                if self.stream is not None:
                    try:
                        self.stream.stop()
                        self.stream.close()
                    except Exception:
                        pass
                if req_id is not None:
                    self.emit({"id": req_id, "ok": True})
                return
            else:
                raise ValueError(f"未知命令: {cmd}")

            if req_id is not None:
                self.emit({"id": req_id, "ok": True, **res})
        except Exception as err:
            if req_id is not None and not req.get("_replied"):
                self.emit({"id": req_id, "ok": False, "error": str(err)})
            else:
                sys.stderr.write(f"[vst_host] command {cmd} failed: {err}\n")

    def _stdin_reader(self) -> None:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except Exception as parse_err:
                sys.stderr.write(f"[vst_host] invalid JSON: {parse_err}\n")
                continue
            if not isinstance(req, dict):
                continue
            # 极速通道：无 id 的实时 midi 与 set_volume 直接入队，无需等待重命令
            cmd = req.get("cmd")
            if cmd == "midi" and req.get("id") is None:
                self._cmd_midi(req)
            elif cmd == "set_volume" and req.get("id") is None:
                self.gain = max(0.0, min(1.5, float(req.get("gain", 0.85))))
            else:
                self.cmd_queue.put(req)
        # stdin EOF -> 优雅退出
        self.cmd_queue.put({"cmd": "shutdown"})

    def run_forever(self) -> None:
        threading.Thread(target=self._stdin_reader, daemon=True).start()
        self.emit({"event": "ready", "sampleRate": SAMPLE_RATE, "blockSize": BLOCK_SIZE})

        while self.running:
            # 1. 优先处理所有控制命令（在主线程执行，绝对单线程安全）
            try:
                while True:
                    req = self.cmd_queue.get_nowait()
                    self._handle_one_command(req)
                    if not self.running:
                        return
            except queue.Empty:
                pass

            # 2. 若已有激活 VST3 插件且声卡缓冲未满，在主线程渲染下一块 512 采样音频
            pid = self.active_plugin_id
            plugin = self.plugins.get(pid) if pid else None
            if (plugin is not None or self.ensemble.parts) and not self.audio_queue.full():
                try:
                    chunk = self._render_one_block(plugin) if plugin is not None else None
                    if self.ensemble.parts:
                        mixed = self.ensemble.mix()
                        chunk = mixed if chunk is None else np.clip(mixed + chunk, -0.98, 0.98)
                    self.audio_queue.put(chunk, timeout=0.02)
                except queue.Full:
                    pass
                except Exception as render_err:
                    sys.stderr.write(f"[vst_host] render error: {render_err}\n")
                    time.sleep(0.01)
            else:
                # 无活动插件或缓冲已满：短暂等待新命令（~4ms 极低延迟响应）
                try:
                    req = self.cmd_queue.get(timeout=0.004)
                    self._handle_one_command(req)
                except queue.Empty:
                    pass


if __name__ == "__main__":
    host = VstAudioHost()
    host.run_forever()
