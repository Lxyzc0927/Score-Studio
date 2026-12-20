# -*- coding: utf-8 -*-
"""
FL 工程原配音库编译器（Kontakt 8 真声多采样 + DirectWave + FLP 校准实录管弦 -> SF3）

功能：
1. 直接以本机 FL 工程（Moonlight-Rebuild-D.flp / Moonlight-Air.flp）实际选用的全部音色为蓝本：
   - Kontakt 8 (本机 VST3 无头真声多采样，真立体声 44.1 kHz)：
     * GM 0  : K8 Piano Uno（20 键区 × 2 力度层，对应 FLP CH00-02 / Score P1 钢琴）
     * GM 48 : K8 Sordino Violins（13 键区无缝循环，对应 FLP CH07 / Score P12 小提琴）
     * GM 52 : K8 Luminous Choir（13 键区无缝循环，对应 FLP CH20 / Score P9 人声合唱）
   - FL Studio DirectWave 多采样：
     * GM 49 : FL Strings Inner（Strings Section.fst，对应 FLP CH06 / Score P13 内声部弦乐）
     * GM 53 : FL Choir Soprano（Choir Ahh.fst，对应 FLP CH21）
   - FL 工程 Samples/ 全部 18 支精准校音实录采样：
     * GM 1  : FL Felt Piano
     * GM 10 : FL Glass & Crystal（低中音 Glass + 高音 Crystal，对应 Score P11 水晶钟琴）
     * GM 40 : FL Arco Strings
     * GM 41 : FL Strings Divisi
     * GM 42 : FL Cello（对应 Score P14 大提琴）
     * GM 43 : FL Double Bass（对应 Score P15 低音提琴）
     * GM 46 : FL Harp（对应 Score P10 竖琴）
     * GM 60 : FL French Horn（对应 Score P7 圆号）
     * GM 68 : FL Oboe（对应 Score P4 双簧管）
     * GM 70 : FL Bassoon（对应 Score P6 巴松）
     * GM 71 : FL Clarinet（对应 Score P5 单簧管）
     * GM 73 : FL Flute（对应 Score P3 长笛）
     * GM 75 : FL Wind Ensemble（对应 Score P8 木管合奏）
     * GM 78 : FL Tin Whistle（4 分域 CC0 凯尔特哨笛 Low/D/High/Air，对应 Score P2 凯尔特哨笛）
2. 叠加在 FL-Studio-2026-GM.sf3 之上，生成标准 SF3 音库 `soundfonts/Moonlight-FL-Project.sf3`，
   使浏览器 SpessaSynth 无需打开 FL Studio 即可 15 声部零延迟完整还原 FL 工程原配音色。
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import math
import os
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from scipy.io import wavfile

# 隔离 C++ VST3 DLL 的 stdout 输出，保证 --json 输出绝对纯净
_ORIG_STDOUT_FD = os.dup(1)
os.dup2(2, 1)
_CLEAN_OUT = os.fdopen(_ORIG_STDOUT_FD, "w", encoding="utf-8", buffering=1)

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
sys.path.insert(0, str(SCRIPT_DIR))

from build_fl_soundfont import (
    CATEGORY_ENV,
    GEN_ATTACK_VOL_ENV,
    GEN_COARSE_TUNE,
    GEN_INIT_ATTEN,
    GEN_INSTRUMENT,
    GEN_KEY_RANGE,
    GEN_OVERRIDING_ROOT_KEY,
    GEN_PAN,
    GEN_RELEASE_VOL_ENV,
    GEN_SAMPLE_ID,
    GEN_SAMPLE_MODES,
    GEN_VEL_RANGE,
    cstr20,
    encode_pcm16_to_ogg,
    find_fl_root,
    make_chunk,
    make_list,
    measure_pcm_rms_db,
    parse_fl_dw_preset,
    parse_sf,
    transcode_wav_to_sf3_streams,
)
from vst_host import DEFAULT_PLUGIN_PATHS, wrap_icomponent_as_vc2

SAMPLE_RATE = 44100
TARGET_RMS_DB = -17.5

SAMPLES_CANDIDATES = [
    Path(r"C:\Antigravity\MoonScore_Rebuild\Samples"),
    Path(r"C:\codex\MoonScore\Samples"),
]

K8_PRESETS_DIR = ROOT_DIR / "data" / "vst-presets" / "kontakt8"
K8_CACHE_DIR = K8_PRESETS_DIR / "multisamples"


def u16_s16(val: int) -> int:
    return struct.unpack("<H", struct.pack("<h", max(-32768, min(32767, int(val)))))[0]


def make_crossfade_loop(stereo: np.ndarray, lstart: int, lend: int, xfade: int = 8192) -> np.ndarray:
    """在立体声波形 (N, 2) 的循环区间 [lstart, lend] 尾部注入等功率交叉淡化，彻底消除循环接缝咔哒声。"""
    out = stereo.copy()
    n = out.shape[0]
    lend = min(lend, n - 1)
    lstart = max(xfade + 64, min(lstart, lend - xfade * 2))
    if lend - lstart <= xfade * 2:
        return out
    t = np.linspace(0.0, 0.5 * math.pi, xfade, dtype=np.float32)[:, None]
    w_out = np.cos(t)
    w_in = np.sin(t)
    # 将循环点前 xfade 采样平滑融到循环尾部，确保 lend 处波形与 lstart 处无缝连续
    tail_slice = out[lend - xfade : lend]
    pre_slice = out[lstart - xfade : lstart]
    out[lend - xfade : lend] = tail_slice * w_out + pre_slice * w_in
    return out


def render_kontakt_multisamples(force: bool = False) -> Dict[str, List[dict]]:
    """
    通过本机 Kontakt 8.vst3 无头离线渲染 FL 工程选用的 3 套 Kontakt 8 乐器多采样，
    并缓存到 data/vst-presets/kontakt8/multisamples/ 以便秒级复用。
    """
    K8_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    specs = [
        {
            "id": "piano-uno",
            "state": K8_PRESETS_DIR / "piano-uno.k8state",
            "name": "K8 Piano Uno",
            "program": 0,
            "loop": False,
            "atk_tc": -12000,
            "rel_tc": -1150,
            "notes": [24, 30, 36, 40, 44, 48, 52, 56, 60, 64, 68, 72, 76, 80, 84, 88, 92, 96],
            "vels": [(60, 0, 82), (106, 83, 127)],
        },
        {
            "id": "sordino-violins",
            "state": K8_PRESETS_DIR / "sordino-violins.k8state",
            "name": "K8 Sordino Vln",
            "program": 48,
            "loop": True,
            "atk_tc": -4600,
            "rel_tc": -950,
            "notes": [55, 58, 61, 64, 67, 70, 73, 76, 79, 82, 85, 88, 91],
            "vels": [(98, 0, 127)],
        },
        {
            "id": "luminous-choir",
            "state": K8_PRESETS_DIR / "luminous-choir.k8state",
            "name": "K8 Luminous Chr",
            "program": 52,
            "loop": True,
            "atk_tc": -3600,
            "rel_tc": -850,
            "notes": [48, 51, 54, 57, 60, 63, 66, 69, 72, 75, 78, 81, 84],
            "vels": [(100, 0, 127)],
        },
    ]

    # 检查是否已全部缓存
    def zone_wav_path(inst_id: str, midi: int, vel: int) -> Path:
        return K8_CACHE_DIR / inst_id / f"n{midi:03d}_v{vel:03d}.wav"

    need_render = False
    for sp in specs:
        for m in sp["notes"]:
            for vel, _, _ in sp["vels"]:
                if force or not zone_wav_path(sp["id"], m, vel).exists():
                    need_render = True
                    break

    if need_render:
        from pedalboard import load_plugin

        k8_path = DEFAULT_PLUGIN_PATHS["kontakt8"]
        if not Path(k8_path).exists():
            raise FileNotFoundError(f"未找到本机 Kontakt 8.vst3: {k8_path}")

        t0 = time.time()
        sys.stderr.write("[flp-sf3] Loading Kontakt 8.vst3 for offline multisampling...\n")
        plugin = load_plugin(k8_path)
        tpl = plugin.raw_state
        sys.stderr.write(f"[flp-sf3] Kontakt 8 loaded in {time.time() - t0:.2f}s\n")

        for sp in specs:
            inst_dir = K8_CACHE_DIR / sp["id"]
            inst_dir.mkdir(parents=True, exist_ok=True)
            missing_jobs = [
                (m, vel)
                for m in sp["notes"]
                for vel, _, _ in sp["vels"]
                if force or not zone_wav_path(sp["id"], m, vel).exists()
            ]
            if not missing_jobs:
                continue

            ts = time.time()
            # 切状态前执行短 flush
            _ = plugin(
                [(bytes([0xB0, 64, 0]), 0.0), (bytes([0xB0, 123, 0]), 0.0)],
                duration=64 / float(SAMPLE_RATE),
                sample_rate=SAMPLE_RATE,
                buffer_size=64,
                reset=True,
            )
            vc2 = wrap_icomponent_as_vc2(tpl, sp["state"].read_bytes())
            plugin.raw_state = vc2
            # 预热 0.1s 避免首音瞬态
            _ = plugin([], duration=0.1, sample_rate=SAMPLE_RATE, buffer_size=512, reset=True)
            sys.stderr.write(f"[flp-sf3] Switched to {sp['id']} in {time.time() - ts:.2f}s, rendering {len(missing_jobs)} zones...\n")

            for m, vel in missing_jobs:
                if sp["loop"]:
                    hold_dur = 2.95
                    total_dur = 3.15
                    msgs = [
                        (bytes([0x90, m, vel]), 0.01),
                        (bytes([0x80, m, 0]), hold_dur),
                    ]
                else:
                    # 钢琴自然衰减：低音略长、高音略短
                    hold_dur = 3.1 if m <= 48 else (2.4 if m <= 72 else 1.7)
                    total_dur = hold_dur + 0.25
                    msgs = [
                        (bytes([0x90, m, vel]), 0.005),
                        (bytes([0x80, m, 0]), hold_dur),
                    ]

                buf = plugin(
                    msgs,
                    duration=total_dur,
                    sample_rate=SAMPLE_RATE,
                    buffer_size=512,
                    reset=True,
                )
                # pedalboard 返回 (channels, samples)
                if buf.ndim == 2 and buf.shape[0] >= 2:
                    st = buf[:2, :].T.astype(np.float32)
                elif buf.ndim == 2 and buf.shape[0] == 1:
                    st = np.repeat(buf[0:1, :].T.astype(np.float32), 2, axis=1)
                else:
                    st = np.zeros((int(total_dur * SAMPLE_RATE), 2), dtype=np.float32)

                # 裁掉起音前微小静音（保留约 3ms 安全护边，确保实时触发零拖拍）
                env = np.max(np.abs(st), axis=1)
                pk = float(np.max(env))
                if pk > 1e-4:
                    first_active = int(np.argmax(env > pk * 0.008))
                    trim_start = max(0, first_active - 128)
                    st = st[trim_start:]

                # 尾端平滑淡出防爆音
                fo = min(2205, st.shape[0] // 8)
                if fo > 16:
                    st[-fo:] *= np.linspace(1.0, 0.0, fo, dtype=np.float32)[:, None]

                if sp["loop"] and st.shape[0] > SAMPLE_RATE * 2:
                    ls = int(st.shape[0] * 0.36)
                    le = int(st.shape[0] * 0.86)
                    st = make_crossfade_loop(st, ls, le, xfade=min(8192, (le - ls) // 4))

                pcm16 = np.clip(st * 32767.0, -32767, 32767).astype("<i2")
                wavfile.write(zone_wav_path(sp["id"], m, vel), SAMPLE_RATE, pcm16)

    # 整理返回每个乐器的完整键区表（自动剔除超出乐器音域的静音采样，确保全 88 键 100% 有声）
    result: Dict[str, List[dict]] = {}
    for sp in specs:
        # 按音高筛选出至少有一个非静音力度层的有效音高
        audible_notes = []
        for m in sorted(sp["notes"]):
            ok_any = False
            for vel, _, _ in sp["vels"]:
                wp = zone_wav_path(sp["id"], m, vel)
                if wp.exists():
                    _, d = wavfile.read(wp)
                    if float(np.max(np.abs(d))) > 60.0:  # > -55 dBFS
                        ok_any = True
                        break
            if ok_any:
                audible_notes.append(m)

        zones = []
        for idx, m in enumerate(audible_notes):
            lo = 0 if idx == 0 else (audible_notes[idx - 1] + m) // 2 + 1
            hi = 127 if idx == len(audible_notes) - 1 else (m + audible_notes[idx + 1]) // 2
            for vel, v_lo, v_hi in sp["vels"]:
                wp = zone_wav_path(sp["id"], m, vel)
                if not wp.exists():
                    continue
                # 保留 Piano Uno 轻重两层力度对比（soft -5.5 dB, forte 0 dB）
                target_db = -23.0 if (len(sp["vels"]) > 1 and vel < 80) else TARGET_RMS_DB
                zones.append({
                    "wav_path": str(wp),
                    "root_key": m,
                    "low_key": lo,
                    "high_key": hi,
                    "low_vel": v_lo,
                    "high_vel": v_hi,
                    "loop": sp["loop"],
                    "normalize_db": target_db,
                })
        result[sp["id"]] = {
            "meta": sp,
            "zones": zones,
        }
    return result


def encode_stereo_wav_to_sf3(wav_path_str: str, normalize_db: Optional[float] = None) -> dict:
    """将 44.1 kHz PCM WAV (mono 或 stereo) 编码为 SF3 单声道/双声道 Vorbis 流并测量活跃 RMS。"""
    wp = Path(wav_path_str)
    sr, data = wavfile.read(wp)
    if data.dtype == np.int16:
        arr_f = data.astype(np.float32) / 32768.0
    elif data.dtype == np.int32:
        arr_f = data.astype(np.float32) / 2147483648.0
    else:
        arr_f = data.astype(np.float32)

    if normalize_db is not None:
        # 使用活跃前段（避开静音尾）精准归一化到目标 RMS，同时软保护峰值 <= 0.88 防削波
        head = arr_f[: min(arr_f.shape[0], int(sr * 1.8))]
        cur_rms = float(np.sqrt(np.mean(head * head) + 1e-12))
        cur_pk = float(np.max(np.abs(arr_f)) + 1e-12)
        if cur_pk > 1e-4:
            target_rms = 10.0 ** (normalize_db / 20.0)
            gain = min(target_rms / cur_rms, 0.88 / cur_pk)
            arr_f = np.clip(arr_f * gain, -0.92, 0.92)

    arr = np.clip(arr_f * 32767.0, -32767, 32767).astype("<i2")

    if arr.ndim == 1:
        frames = arr.shape[0]
        pcm_bytes = arr.astype("<i2").tobytes()
        rms_db = measure_pcm_rms_db(pcm_bytes)
        ogg_l = encode_pcm16_to_ogg(pcm_bytes, sr)
        return {
            "key": wav_path_str,
            "channels": 1,
            "sr": sr,
            "frames": frames,
            "rms_db": rms_db,
            "ogg_l": ogg_l,
            "ogg_r": None,
        }

    frames = arr.shape[0]
    left_pcm = np.ascontiguousarray(arr[:, 0], dtype="<i2").tobytes()
    right_pcm = np.ascontiguousarray(arr[:, 1], dtype="<i2").tobytes()
    rms_db = measure_pcm_rms_db(left_pcm)
    ogg_l = encode_pcm16_to_ogg(left_pcm, sr)
    ogg_r = encode_pcm16_to_ogg(right_pcm, sr)
    return {
        "key": wav_path_str,
        "channels": 2,
        "sr": sr,
        "frames": frames,
        "rms_db": rms_db,
        "ogg_l": ogg_l,
        "ogg_r": ogg_r,
    }


def find_samples_dir() -> Path:
    for p in SAMPLES_CANDIDATES:
        if p.exists() and (p / "Tin Whistle - D.wav").exists():
            return p
    raise FileNotFoundError("未找到 FL 工程 Samples 目录（MoonScore_Rebuild/Samples）")


def build_flp_project_sf3(
    out_sf3_path: Path,
    fl_root: Optional[Path] = None,
    force_k8: bool = False,
    workers: int = 8,
) -> dict:
    t_start = time.time()
    fl_root = find_fl_root(str(fl_root) if fl_root else None)
    samples_dir = find_samples_dir()

    # 以 FL-Studio-2026-GM.sf3 为基底（保留 26 套 FL DirectWave + 全部 128 GM + 鼓组），若无则退回 FluidR3Mono_GM.sf3
    base_sf3_path = ROOT_DIR / "soundfonts" / "FL-Studio-2026-GM.sf3"
    if not base_sf3_path.exists():
        base_sf3_path = ROOT_DIR / "soundfonts" / "FluidR3Mono_GM.sf3"
    if not base_sf3_path.exists():
        raise FileNotFoundError(f"缺少基底音库: {base_sf3_path}")

    # 1. 无头渲染/读取 Kontakt 8 三套核心乐器多采样
    k8_packs = render_kontakt_multisamples(force=force_k8)

    # 2. 定义全部 FL 工程 WAV 采样乐器（精确匹配 Moonlight-Rebuild-D.flp）
    flp_wav_specs = [
        {
            "program": 1, "name": "FL Felt Piano", "atk_tc": -12000, "rel_tc": -1150, "loop": False,
            "zones": [("Felt Piano.wav", 60, 0, 127)],
        },
        {
            "program": 10, "name": "FL Glass Crystal", "atk_tc": -10500, "rel_tc": -900, "loop": False,
            "zones": [
                ("Glass.wav", 60, 0, 85),
                ("Crystal.wav", 60, 86, 127),
            ],
        },
        {
            "program": 40, "name": "FL Arco Strings", "atk_tc": -4600, "rel_tc": -1000, "loop": True,
            "zones": [("Arco Strings.wav", 60, 0, 127)],
        },
        {
            "program": 41, "name": "FL Upper Divisi", "atk_tc": -4600, "rel_tc": -1000, "loop": True,
            "zones": [("Strings - Upper Divisi.wav", 60, 0, 127)],
        },
        {
            "program": 42, "name": "FL Cello Bass", "atk_tc": -4800, "rel_tc": -1100, "loop": True,
            "zones": [("Cello.wav", 60, 0, 127)],
        },
        {
            "program": 43, "name": "FL Double Bass", "atk_tc": -4800, "rel_tc": -1150, "loop": True,
            "zones": [("Double Bass.wav", 60, 0, 127)],
        },
        {
            "program": 46, "name": "FL Concert Harp", "atk_tc": -12000, "rel_tc": -650, "loop": False,
            "zones": [("Harp.wav", 60, 0, 127)],
        },
        {
            "program": 60, "name": "FL French Horn", "atk_tc": -5200, "rel_tc": -1300, "loop": True,
            "zones": [("French Horn.wav", 60, 0, 127)],
        },
        {
            "program": 68, "name": "FL Oboe", "atk_tc": -5600, "rel_tc": -1500, "loop": True,
            "zones": [("Oboe.wav", 60, 0, 127)],
        },
        {
            "program": 70, "name": "FL Bassoon", "atk_tc": -5600, "rel_tc": -1450, "loop": True,
            "zones": [("Bassoon.wav", 60, 0, 127)],
        },
        {
            "program": 71, "name": "FL Clarinet", "atk_tc": -5600, "rel_tc": -1500, "loop": True,
            "zones": [("Clarinet.wav", 60, 0, 127)],
        },
        {
            "program": 73, "name": "FL Flute", "atk_tc": -5400, "rel_tc": -1450, "loop": True,
            "zones": [("Flute.wav", 60, 0, 127)],
        },
        {
            "program": 75, "name": "FL Wind Ensemble", "atk_tc": -5000, "rel_tc": -1350, "loop": True,
            "zones": [("Wind Ensemble.wav", 60, 0, 127)],
        },
        {
            "program": 78, "name": "FL Tin Whistle", "atk_tc": -6400, "rel_tc": -1750, "loop": True,
            "zones": [
                ("Tin Whistle - Low.wav", 60, 0, 76),
                ("Tin Whistle - D.wav", 60, 77, 82),
                ("Tin Whistle - High.wav", 60, 83, 85),
                ("Tin Whistle - Air.wav", 60, 86, 127),
            ],
        },
    ]

    # 3. 收集所有需要编码为 Vorbis 的 WAV 文件（Kontakt 8 带自动响度归一化 + FLP Samples）
    wav_encode_jobs: Dict[str, Optional[float]] = {}
    for pack in k8_packs.values():
        for z in pack["zones"]:
            wav_encode_jobs[z["wav_path"]] = z.get("normalize_db")
    for spec in flp_wav_specs:
        for fname, _, _, _ in spec["zones"]:
            p = samples_dir / fname
            if p.exists():
                wav_encode_jobs[str(p)] = None

    encoded_wavs: Dict[str, dict] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [
            pool.submit(encode_stereo_wav_to_sf3, wp, norm_db)
            for wp, norm_db in sorted(wav_encode_jobs.items())
        ]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            encoded_wavs[res["key"]] = res

    # 4. 提取 FL 工程使用的 2 套 DirectWave 乐器（CH06 Strings Section -> GM 49, CH21 Choir Ahh -> GM 53）
    dw_specs = [
        (r"Orchestral\Strings Section.fst", 49, "FL Strings Inner", "strings"),
        (r"Orchestral\Choir Ahh.fst", 53, "FL Choir Soprano", "choir"),
    ]
    dw_parsed = []
    dw_tasks: Dict[str, dict] = {}
    if fl_root:
        for rel_fst, prog, sf_name, cat in dw_specs:
            full_fst = fl_root / "Data" / "Patches" / "Packs" / "Instruments" / rel_fst
            if not full_fst.exists():
                continue
            zones = parse_fl_dw_preset(fl_root, rel_fst)
            if not zones:
                continue
            for z in zones:
                k = z["wav_path"]
                if k not in dw_tasks:
                    dw_tasks[k] = {"key": k, "wav_path": k, "channels": z["channels"], "sr": z["sr"]}
            dw_parsed.append({"rel": rel_fst, "program": prog, "name": sf_name, "category": cat, "zones": zones})

    encoded_dw: Dict[str, dict] = {}
    if dw_tasks:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futs = [pool.submit(transcode_wav_to_sf3_streams, t) for t in dw_tasks.values()]
            for fut in concurrent.futures.as_completed(futs):
                res = fut.result()
                encoded_dw[res["key"]] = res

    # 5. 解析基底 SF3 并追加所有 FL 工程原配音色
    base = parse_sf(base_sf3_path.read_bytes())
    smpl = base["smpl"]
    shdrs = list(base["shdrs"])
    insts = list(base["insts"])
    ibags = list(base["ibags"][:-1])
    imods = list(base["imods"][:-1])
    igens = list(base["igens"][:-1])

    base_presets_expanded = []
    for idx, ph in enumerate(base["phdrs"]):
        pb0 = ph["pbag"]
        pb1 = base["phdrs"][idx + 1]["pbag"] if idx + 1 < len(base["phdrs"]) else base["eop_pbag"]
        bags = []
        for bi in range(pb0, pb1):
            g0, m0 = base["pbags"][bi]
            g1, m1 = base["pbags"][bi + 1]
            bags.append({"gens": base["pgens"][g0:g1], "mods": base["pmods"][m0:m1]})
        base_presets_expanded.append({
            "name": ph["name"],
            "preset": ph["preset"],
            "bank": ph["bank"],
            "lib": ph["lib"],
            "genre": ph["genre"],
            "morph": ph["morph"],
            "bags": bags,
        })

    def append_sample(name: str, ogg_bytes: bytes, frames: int, lstart: int, lend: int, sr: int, pitch: int, corr: int, link: int, stype: int) -> int:
        st = len(smpl)
        smpl.extend(ogg_bytes)
        en = len(smpl)
        sid = len(shdrs)
        shdrs.append({
            "name": name[:19],
            "start": st,
            "end": en,
            "lstart": max(0, min(lstart, max(0, frames - 2))),
            "lend": max(0, min(lend, max(0, frames - 1))),
            "sr": sr,
            "pitch": max(0, min(127, pitch)),
            "corr": max(-99, min(99, corr)),
            "link": link,
            "type": stype,
        })
        return sid

    def add_ibag(gen_list: List[Tuple[int, int]]):
        ibags.append((len(igens), len(imods)))
        igens.extend(gen_list)

    override_presets: Dict[Tuple[int, int], dict] = {}
    summary_instruments = []

    # 5A. 写入 3 套 Kontakt 8 真声多采样乐器
    for k_idx, (inst_key, pack) in enumerate(k8_packs.items()):
        meta = pack["meta"]
        zones = pack["zones"]
        rms_vals = [encoded_wavs[z["wav_path"]]["rms_db"] for z in zones if z["wav_path"] in encoded_wavs]
        med_rms = float(np.median(rms_vals)) if rms_vals else TARGET_RMS_DB
        atten_cb = int(round(max(0.0, min(200.0, (med_rms - TARGET_RMS_DB) * 10.0))))

        inst_id = len(insts)
        insts.append({"name": meta["name"][:19], "ibag": len(ibags)})
        g_gens = [
            (GEN_ATTACK_VOL_ENV, u16_s16(meta["atk_tc"])),
            (GEN_RELEASE_VOL_ENV, u16_s16(meta["rel_tc"])),
        ]
        if atten_cb > 0:
            g_gens.append((GEN_INIT_ATTEN, atten_cb))
        add_ibag(g_gens)

        for zi, z in enumerate(zones):
            enc = encoded_wavs[z["wav_path"]]
            frames = enc["frames"]
            use_loop = bool(z["loop"] and frames > SAMPLE_RATE * 2)
            lstart = int(frames * 0.36) if use_loop else 0
            lend = int(frames * 0.86) if use_loop else max(0, frames - 1)
            kr_val = (z["low_key"] & 0xFF) | ((z["high_key"] & 0xFF) << 8)
            vr_val = (z["low_vel"] & 0xFF) | ((z["high_vel"] & 0xFF) << 8)
            sname = f"K8{k_idx}_{zi:02d}"

            def emit_k8_bag(sid: int, pan_val: Optional[int]):
                g = [(GEN_KEY_RANGE, kr_val)]
                if z["low_vel"] > 0 or z["high_vel"] < 127:
                    g.append((GEN_VEL_RANGE, vr_val))
                if pan_val is not None:
                    g.append((GEN_PAN, u16_s16(pan_val)))
                if use_loop:
                    g.append((GEN_SAMPLE_MODES, 1))
                g.append((GEN_OVERRIDING_ROOT_KEY, z["root_key"]))
                g.append((GEN_SAMPLE_ID, sid))
                add_ibag(g)

            if enc["channels"] == 1:
                sid = append_sample(sname, enc["ogg_l"], frames, lstart, lend, enc["sr"], z["root_key"], 0, 0, 0x11)
                emit_k8_bag(sid, None)
            else:
                sid_l = len(shdrs)
                sid_r = sid_l + 1
                append_sample(sname + "L", enc["ogg_l"], frames, lstart, lend, enc["sr"], z["root_key"], 0, sid_r, 0x14)
                append_sample(sname + "R", enc["ogg_r"], frames, lstart, lend, enc["sr"], z["root_key"], 0, sid_l, 0x12)
                emit_k8_bag(sid_l, -500)
                emit_k8_bag(sid_r, 500)

        override_presets[(0, meta["program"])] = {
            "name": meta["name"][:19],
            "preset": meta["program"],
            "bank": 0,
            "lib": 0,
            "genre": 0,
            "morph": 0,
            "bags": [{"gens": [(GEN_INSTRUMENT, inst_id)], "mods": []}],
        }
        summary_instruments.append({
            "name": meta["name"],
            "source": f"Kontakt 8 ({meta['id']}.k8state)",
            "program": meta["program"],
            "zones": len(zones),
            "rmsDb": round(med_rms, 1),
        })

    # 5B. 写入 2 套 FL DirectWave 乐器（GM 49 Strings Inner, GM 53 Choir Soprano）
    for d_idx, pr in enumerate(dw_parsed):
        zones = pr["zones"]
        cat = pr["category"]
        atk_tc, rel_tc = CATEGORY_ENV.get(cat, (-4800, -1000))
        rms_vals = [encoded_dw[z["wav_path"]]["rms_db"] for z in zones if z["wav_path"] in encoded_dw]
        med_rms = float(np.median(rms_vals)) if rms_vals else TARGET_RMS_DB
        atten_cb = int(round(max(0.0, min(220.0, (med_rms - TARGET_RMS_DB) * 10.0))))

        inst_id = len(insts)
        insts.append({"name": pr["name"][:19], "ibag": len(ibags)})
        g_gens = [(GEN_ATTACK_VOL_ENV, u16_s16(atk_tc)), (GEN_RELEASE_VOL_ENV, u16_s16(rel_tc))]
        if atten_cb > 0:
            g_gens.append((GEN_INIT_ATTEN, atten_cb))
        add_ibag(g_gens)

        for zi, z in enumerate(zones):
            enc = encoded_dw.get(z["wav_path"])
            if not enc:
                continue
            frames = enc["frames"]
            use_loop = False
            lstart, lend = 0, max(0, frames - 1)
            if z["loop_mode"] in (2, 3) and frames > 2048:
                ls = min(z["loop_start"], frames - 512)
                le = min(z["loop_end"] if z["loop_end"] > 0 else frames - 1, frames - 1)
                if cat == "choir" and ls < 2048 and frames > 16000:
                    ls = int(frames * 0.28)
                    le = int(frames * 0.92)
                if le > ls + 256:
                    use_loop = True
                    lstart, lend = ls, le
            kr_val = (z["low_key"] & 0xFF) | ((z["high_key"] & 0xFF) << 8)
            vr_val = (z["low_vel"] & 0xFF) | ((z["high_vel"] & 0xFF) << 8)
            sname = f"DW{d_idx}_{zi:02d}"

            def emit_dw_bag(sid: int, pan_val: Optional[int]):
                g = [(GEN_KEY_RANGE, kr_val)]
                if z["low_vel"] > 0 or z["high_vel"] < 127:
                    g.append((GEN_VEL_RANGE, vr_val))
                if pan_val is not None:
                    g.append((GEN_PAN, u16_s16(pan_val)))
                if z["semi"] != 0:
                    g.append((GEN_COARSE_TUNE, u16_s16(z["semi"])))
                if use_loop:
                    g.append((GEN_SAMPLE_MODES, 1))
                g.append((GEN_OVERRIDING_ROOT_KEY, z["root_key"]))
                g.append((GEN_SAMPLE_ID, sid))
                add_ibag(g)

            if enc["channels"] == 1:
                sid = append_sample(sname, enc["ogg_l"], frames, lstart, lend, 44100, z["root_key"], z["fine"], 0, 0x11)
                emit_dw_bag(sid, None)
            else:
                sid_l = len(shdrs)
                sid_r = sid_l + 1
                append_sample(sname + "L", enc["ogg_l"], frames, lstart, lend, 44100, z["root_key"], z["fine"], sid_r, 0x14)
                append_sample(sname + "R", enc["ogg_r"], frames, lstart, lend, 44100, z["root_key"], z["fine"], sid_l, 0x12)
                emit_dw_bag(sid_l, -500)
                emit_dw_bag(sid_r, 500)

        override_presets[(0, pr["program"])] = {
            "name": pr["name"][:19],
            "preset": pr["program"],
            "bank": 0,
            "lib": 0,
            "genre": 0,
            "morph": 0,
            "bags": [{"gens": [(GEN_INSTRUMENT, inst_id)], "mods": []}],
        }
        summary_instruments.append({
            "name": pr["name"],
            "source": f"FL DirectWave ({pr['rel']})",
            "program": pr["program"],
            "zones": len(zones),
            "rmsDb": round(med_rms, 1),
        })

    # 5C. 写入 14 套 FL 工程 Samples/*.wav 精准校准实录乐器
    for w_idx, spec in enumerate(flp_wav_specs):
        valid_zones = []
        for fname, root_k, lo_k, hi_k in spec["zones"]:
            wp = str(samples_dir / fname)
            if wp in encoded_wavs:
                valid_zones.append((wp, root_k, lo_k, hi_k))
        if not valid_zones:
            continue

        rms_vals = [encoded_wavs[wp]["rms_db"] for wp, _, _, _ in valid_zones]
        med_rms = float(np.median(rms_vals))
        atten_cb = int(round(max(0.0, min(200.0, (med_rms - TARGET_RMS_DB) * 10.0))))

        inst_id = len(insts)
        insts.append({"name": spec["name"][:19], "ibag": len(ibags)})
        g_gens = [
            (GEN_ATTACK_VOL_ENV, u16_s16(spec["atk_tc"])),
            (GEN_RELEASE_VOL_ENV, u16_s16(spec["rel_tc"])),
        ]
        if atten_cb > 0:
            g_gens.append((GEN_INIT_ATTEN, atten_cb))
        add_ibag(g_gens)

        for zi, (wp, root_k, lo_k, hi_k) in enumerate(valid_zones):
            enc = encoded_wavs[wp]
            frames = enc["frames"]
            use_loop = bool(spec["loop"] and frames > SAMPLE_RATE * 2)
            lstart = int(frames * 0.22) if use_loop else 0
            lend = int(frames * 0.88) if use_loop else max(0, frames - 1)
            sname = f"MP{w_idx:02d}_{zi}"
            sid = append_sample(sname, enc["ogg_l"], frames, lstart, lend, enc["sr"], root_k, 0, 0, 0x11)
            kr_val = (lo_k & 0xFF) | ((hi_k & 0xFF) << 8)
            zg = [(GEN_KEY_RANGE, kr_val)]
            if use_loop:
                zg.append((GEN_SAMPLE_MODES, 1))
            zg.append((GEN_OVERRIDING_ROOT_KEY, root_k))
            zg.append((GEN_SAMPLE_ID, sid))
            add_ibag(zg)

        override_presets[(0, spec["program"])] = {
            "name": spec["name"][:19],
            "preset": spec["program"],
            "bank": 0,
            "lib": 0,
            "genre": 0,
            "morph": 0,
            "bags": [{"gens": [(GEN_INSTRUMENT, inst_id)], "mods": []}],
        }
        summary_instruments.append({
            "name": spec["name"],
            "source": ", ".join(fn for fn, _, _, _ in spec["zones"]),
            "program": spec["program"],
            "zones": len(valid_zones),
            "rmsDb": round(med_rms, 1),
        })

    # 6. 合并预置表并按 (bank, preset) 排序封包 SF3
    merged_map = {(p["bank"], p["preset"]): p for p in base_presets_expanded}
    merged_map.update(override_presets)
    merged_presets = sorted(merged_map.values(), key=lambda x: (x["bank"], x["preset"]))

    out_phdr = bytearray()
    out_pbag = bytearray()
    out_pmod = bytearray()
    out_pgen = bytearray()
    pbag_cnt = pmod_cnt = pgen_cnt = 0
    for pr in merged_presets:
        out_phdr += cstr20(pr["name"]) + struct.pack(
            "<HHHIII", pr["preset"], pr["bank"], pbag_cnt, pr["lib"], pr["genre"], pr["morph"]
        )
        for bag in pr["bags"]:
            out_pbag += struct.pack("<HH", pgen_cnt, pmod_cnt)
            pbag_cnt += 1
            for op, val in bag["gens"]:
                out_pgen += struct.pack("<HH", op, val)
                pgen_cnt += 1
            for m in bag["mods"]:
                out_pmod += m
                pmod_cnt += 1
    out_phdr += cstr20("EOP") + struct.pack("<HHHIII", 0, 0, pbag_cnt, 0, 0, 0)
    out_pbag += struct.pack("<HH", pgen_cnt, pmod_cnt)
    out_pmod += b"\x00" * 10
    out_pgen += struct.pack("<HH", 0, 0)

    ibags.append((len(igens), len(imods)))
    imods.append(b"\x00" * 10)
    igens.append((0, 0))

    out_inst = bytearray()
    for ins in insts:
        out_inst += cstr20(ins["name"]) + struct.pack("<H", ins["ibag"])
    out_inst += cstr20("EOI") + struct.pack("<H", len(ibags) - 1)
    out_ibag = b"".join(struct.pack("<HH", g, m) for g, m in ibags)
    out_imod = b"".join(imods)
    out_igen = b"".join(struct.pack("<HH", op, val) for op, val in igens)

    out_shdr = bytearray()
    for sh in shdrs:
        out_shdr += cstr20(sh["name"]) + struct.pack(
            "<5IBbHH",
            sh["start"], sh["end"], sh["lstart"], sh["lend"], sh["sr"],
            sh["pitch"], sh["corr"], sh["link"], sh["type"],
        )
    out_shdr += cstr20("EOS") + struct.pack("<5IBbHH", 0, 0, 0, 0, 0, 0, 0, 0, 0)

    def zstr(s: str) -> bytes:
        b = s.encode("ascii", "ignore") + b"\x00"
        return b + (b"\x00" if len(b) % 2 == 1 else b"")

    info_list = make_list(
        b"INFO",
        [
            make_chunk(b"ifil", struct.pack("<HH", 3, 1)),
            make_chunk(b"isng", zstr("EMU8000")),
            make_chunk(b"INAM", zstr("Moonlight FL Project Matched SoundFont")),
            make_chunk(b"ISFT", zstr("Astra Score Studio FLP Matcher")),
            make_chunk(b"ICMT", zstr("Exact FL Project timbres: Kontakt 8 (Piano Uno / Sordino Violins / Luminous Choir) + DirectWave + Calibrated Orchestral Samples.")),
        ],
    )
    sdta_list = make_list(b"sdta", [make_chunk(b"smpl", bytes(smpl))])
    pdta_list = make_list(
        b"pdta",
        [
            make_chunk(b"phdr", bytes(out_phdr)),
            make_chunk(b"pbag", bytes(out_pbag)),
            make_chunk(b"pmod", bytes(out_pmod)),
            make_chunk(b"pgen", bytes(out_pgen)),
            make_chunk(b"inst", bytes(out_inst)),
            make_chunk(b"ibag", bytes(out_ibag)),
            make_chunk(b"imod", bytes(out_imod)),
            make_chunk(b"igen", bytes(out_igen)),
            make_chunk(b"shdr", bytes(out_shdr)),
        ],
    )

    riff_body = b"sfbk" + info_list + sdta_list + pdta_list
    sf3_bytes = b"RIFF" + struct.pack("<I", len(riff_body)) + riff_body

    out_sf3_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_sf3_path.with_suffix(".sf3.tmp")
    tmp_path.write_bytes(sf3_bytes)
    os.replace(tmp_path, out_sf3_path)

    return {
        "ok": True,
        "outputPath": str(out_sf3_path),
        "sizeBytes": len(sf3_bytes),
        "sizeMB": round(len(sf3_bytes) / (1024 * 1024), 2),
        "matchedInstruments": len(summary_instruments),
        "totalPresets": len(merged_presets),
        "elapsedSec": round(time.time() - t_start, 2),
        "instruments": summary_instruments,
    }


def main():
    ap = argparse.ArgumentParser(description="Compile FL Project matched SF3 soundfont (with Kontakt 8 multisamples)")
    ap.add_argument("--out", default=str(ROOT_DIR / "soundfonts" / "Moonlight-FL-Project.sf3"))
    ap.add_argument("--force-k8", action="store_true", help="Force re-rendering Kontakt 8 multisamples")
    ap.add_argument("--json", action="store_true", help="Print JSON summary to stdout")
    args = ap.parse_args()

    res = build_flp_project_sf3(Path(args.out), force_k8=args.force_k8)
    if args.json:
        _CLEAN_OUT.write(json.dumps(res, ensure_ascii=False, indent=2) + "\n")
    else:
        _CLEAN_OUT.write(
            f"[OK] Built {res['outputPath']} ({res['sizeMB']} MB, {res['matchedInstruments']} FLP instruments, {res['elapsedSec']}s)\n"
        )
    _CLEAN_OUT.flush()


if __name__ == "__main__":
    main()
