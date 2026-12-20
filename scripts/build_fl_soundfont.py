# -*- coding: utf-8 -*-
"""
FL Studio 2026 原厂音库 -> Astra Score Studio (SpessaSynth SF3) 编译器

功能：
1. 自动探测本机 FL Studio 2026（或环境变量 FL_STUDIO_DIR 指定目录）的
   `Data/Patches/Packs/Instruments`（25 套已校准 DirectWave 多采样乐器）
   及 `Data/Patches/Soundfonts/STR_Ensemble.sf2`。
2. 以项目内 `soundfonts/FluidR3Mono_GM.sf3` 为 128 GM + 鼓组基底，将 FL Studio 2026
   的 26 套原生乐器（保留精确键区、循环点、DirectWave tag=504 校准音分、真立体声 L/R 与
   自动响度均衡）无损/高码率 Vorbis 编码并合成为标准 SoundFont 3.1：
   `soundfonts/FL-Studio-2026-GM.sf3`。
3. 同时保留所有未覆盖的 GM 乐器与打击乐通道，确保多声部交响总谱零静音轨、浏览器免开 FL 即刻发声。
"""

import argparse
import concurrent.futures
import json
import math
import os
import struct
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np

# 默认路径自动探测
DEFAULT_FL_CANDIDATES = [
    Path(r"C:\Program Files\Image-Line\FL Studio 2026"),
    Path(r"C:\Program Files\Image-Line\FL Studio 2025"),
    Path(r"C:\Program Files\Image-Line\FL Studio 2024"),
    Path(r"C:\Program Files\Image-Line\FL Studio 21"),
]

# FL Studio 25 套 DirectWave 乐器 -> GM (bank, preset, sf_name, category)
FL_DW_GM_MAP = [
    (r"Keyboard\Close Grand.fst", 0, 0, "FL Close Grand", "piano"),
    (r"Keyboard\Stage Grand.fst", 0, 1, "FL Stage Grand", "piano"),
    (r"Keyboard\Grand Piano.fst", 0, 2, "FL Grand Piano", "piano"),
    (r"Keyboard\Rhodes.fst", 0, 4, "FL Rhodes", "epiano"),
    (r"Keyboard\Electric.fst", 0, 5, "FL Electric", "epiano"),
    (r"Guitar\Classical Acoustic.fst", 0, 24, "FL Classical Gtr", "guitar"),
    (r"Guitar\Piezo.fst", 0, 25, "FL Piezo Guitar", "guitar"),
    (r"Guitar\Jazz.fst", 0, 26, "FL Jazz Guitar", "guitar"),
    (r"Guitar\Strat Pos A.fst", 0, 27, "FL Strat Pos A", "guitar"),
    (r"Guitar\Strat Mute.fst", 0, 28, "FL Strat Mute", "guitar"),
    (r"Guitar\Pignose.fst", 0, 29, "FL Pignose Gtr", "guitar"),
    (r"Guitar\Picked Humb.fst", 0, 30, "FL Picked Humb", "guitar"),
    (r"Guitar\Strat Tremelo.fst", 0, 31, "FL Strat Tremelo", "guitar"),
    (r"Guitar\Strat Pos B.fst", 1, 27, "FL Strat Pos B", "guitar"),
    (r"Bass\Acoustic.fst", 0, 32, "FL Acoustic Bass", "bass"),
    (r"Bass\Ibanez.fst", 0, 33, "FL Ibanez Bass", "bass"),
    (r"Bass\Classic 80.fst", 0, 34, "FL Classic 80", "bass"),
    (r"Bass\Temptated.fst", 0, 35, "FL Temptated Bass", "bass"),
    (r"Bass\Slap.fst", 0, 36, "FL Slap Bass", "bass"),
    (r"Orchestral\Strings Solo.fst", 0, 40, "FL Strings Solo", "strings"),
    (r"Orchestral\Strings Section.fst", 0, 48, "FL Strings Sect", "strings"),
    (r"Orchestral\Choir Ahh.fst", 0, 52, "FL Choir Ahh", "choir"),
    (r"Orchestral\Choir Ooh.fst", 0, 53, "FL Choir Ooh", "choir"),
    (r"Orchestral\Brass Section.fst", 0, 61, "FL Brass Section", "brass"),
    (r"Orchestral\Woodwind Section.fst", 0, 75, "FL Woodwind Sect", "woodwind"),
]

# 每类乐器的自然 ADSR（timecents: 1200 * log2(sec)）
CATEGORY_ENV = {
    "piano": (-12000, -1100),     # attack ~1ms, release ~0.53s
    "epiano": (-12000, -1400),    # attack ~1ms, release ~0.44s
    "guitar": (-12000, -2400),    # attack ~1ms, release ~0.25s
    "bass": (-12000, -2600),      # attack ~1ms, release ~0.22s
    "strings": (-4800, -1000),    # attack ~62ms, release ~0.56s
    "choir": (-3400, -900),       # attack ~140ms, release ~0.59s
    "brass": (-6000, -1500),      # attack ~31ms, release ~0.42s
    "woodwind": (-5600, -1600),   # attack ~39ms, release ~0.40s
}

# SF2 Generator 常量
GEN_PAN = 17
GEN_ATTACK_VOL_ENV = 34
GEN_RELEASE_VOL_ENV = 38
GEN_INSTRUMENT = 41
GEN_KEY_RANGE = 43
GEN_VEL_RANGE = 44
GEN_INIT_ATTEN = 48
GEN_COARSE_TUNE = 51
GEN_FINE_TUNE = 52
GEN_SAMPLE_ID = 53
GEN_SAMPLE_MODES = 54
GEN_OVERRIDING_ROOT_KEY = 58


def find_fl_root(override: Optional[str] = None) -> Optional[Path]:
    if override:
        p = Path(override)
        if p.exists():
            return p
    env_p = os.environ.get("FL_STUDIO_DIR")
    if env_p and Path(env_p).exists():
        return Path(env_p)
    for cand in DEFAULT_FL_CANDIDATES:
        if cand.exists():
            return cand
    return None


def walk_dw_chunks(buf: bytes, start: int, end: int):
    cur = start
    out = []
    while cur + 12 <= end:
        tag, sz, z = struct.unpack_from("<III", buf, cur)
        if z != 0 or sz > end - cur - 12:
            break
        out.append((tag, cur + 12, sz))
        cur += 12 + sz
    return out


def find_dw_outer_tag1(buf: bytes) -> Optional[Tuple[int, int]]:
    off = 0
    while True:
        idx = buf.find(b"\x64\x00\x00\x00", off)
        if idx == -1:
            return None
        if idx >= 12:
            t, s, z = struct.unpack_from("<III", buf, idx - 12)
            if t == 1 and z == 0 and idx + s <= len(buf):
                return idx, s
        off = idx + 1


def extract_ogg_from_fl_wav(wav_bytes: bytes) -> Optional[bytes]:
    """从 FL Studio 0x674F (Ogg-in-WAV) 全文件中按 OggS 页与 serial 精准无损提取纯净 Ogg Vorbis 流。"""
    pages = []
    vs = None
    o = 0
    n = len(wav_bytes)
    while o + 27 <= n:
        idx = wav_bytes.find(b"OggS", o)
        if idx == -1 or idx + 27 > n:
            break
        ver, ht, gran, ser, seq, crc, nseg = struct.unpack_from("<BBqIIIB", wav_bytes, idx + 4)
        he = idx + 27 + nseg
        if he > n:
            break
        bl = sum(wav_bytes[idx + 27 : he])
        pe = he + bl
        if pe > n:
            break
        if vs is None and wav_bytes[he:pe].startswith(b"\x01vorbis"):
            vs = ser
        if vs is not None and ser == vs:
            pages.append(wav_bytes[idx:pe])
        o = pe
    return b"".join(pages) if pages else None


def measure_pcm_rms_db(pcm_bytes: bytes) -> float:
    """计算 16-bit PCM 的活跃段 RMS (dBFS)，用于跨乐器自动响度对齐。"""
    if not pcm_bytes or len(pcm_bytes) < 4:
        return -18.0
    arr = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0
    if arr.size == 0:
        return -18.0
    # 取前 1.2 秒（避免长尾静音拉低钢琴/吉他的响度估计）
    head = arr[: min(arr.size, 44100 * 2)]
    rms = float(np.sqrt(np.mean(head * head) + 1e-12))
    return 20.0 * math.log10(max(rms, 1e-6))


def transcode_wav_to_sf3_streams(task: dict) -> dict:
    """将单个 FL Studio WAV 转为 SF3 单声道/双声道 Ogg Vorbis 流并返回精确帧数与 RMS。"""
    wav_path = Path(task["wav_path"])
    ch = task["channels"]
    wav_bytes = wav_path.read_bytes()
    raw_ogg = extract_ogg_from_fl_wav(wav_bytes)

    with tempfile.TemporaryDirectory(prefix="flsf3_") as td:
        td_path = Path(td)
        if raw_ogg:
            src_path = td_path / "in.ogg"
            src_path.write_bytes(raw_ogg)
        else:
            src_path = wav_path

        # 解码 16-bit PCM 计算精确总帧数与活跃 RMS
        dec = subprocess.run(
            [
                "ffmpeg", "-v", "error", "-i", str(src_path),
                "-f", "s16le", "-acodec", "pcm_s16le", "-ac", str(ch), "-ar", "44100", "pipe:1"
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        pcm = dec.stdout
        total_frames = len(pcm) // (2 * ch)
        rms_db = measure_pcm_rms_db(pcm)

        if ch == 1:
            if raw_ogg and task["sr"] == 44100:
                ogg_mono = raw_ogg
            else:
                out_m = td_path / "m.ogg"
                subprocess.run(
                    [
                        "ffmpeg", "-v", "error", "-y", "-i", str(src_path),
                        "-ac", "1", "-ar", "44100", "-c:a", "libvorbis", "-q:a", "5", str(out_m)
                    ],
                    check=True,
                )
                ogg_mono = out_m.read_bytes()
            return {
                "key": task["key"],
                "channels": 1,
                "frames": total_frames,
                "rms_db": rms_db,
                "ogg_l": ogg_mono,
                "ogg_r": None,
            }

        # 立体声：无损拆分为标准 SF3 独立左/右单声道 Ogg Vorbis 流
        out_l = td_path / "L.ogg"
        out_r = td_path / "R.ogg"
        subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y", "-i", str(src_path),
                "-filter_complex", "channelsplit=channel_layout=stereo[L][R]",
                "-map", "[L]", "-ar", "44100", "-c:a", "libvorbis", "-q:a", "5", str(out_l),
                "-map", "[R]", "-ar", "44100", "-c:a", "libvorbis", "-q:a", "5", str(out_r),
            ],
            check=True,
        )
        return {
            "key": task["key"],
            "channels": 2,
            "frames": total_frames,
            "rms_db": rms_db,
            "ogg_l": out_l.read_bytes(),
            "ogg_r": out_r.read_bytes(),
        }


def encode_pcm16_to_ogg(pcm16: bytes, sr: int) -> bytes:
    with tempfile.TemporaryDirectory(prefix="flsf2_") as td:
        out = Path(td) / "s.ogg"
        subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y",
                "-f", "s16le", "-ar", str(sr), "-ac", "1", "-i", "pipe:0",
                "-c:a", "libvorbis", "-q:a", "5", str(out),
            ],
            input=pcm16,
            check=True,
        )
        return out.read_bytes()


# ---------------- SF2 / SF3 读写器 ----------------

def find_riff_chunk(buf: bytes, start: int, end: int, target: bytes) -> Optional[Tuple[int, int]]:
    p = start
    while p + 8 <= end:
        cid = buf[p : p + 4]
        csz = struct.unpack_from("<I", buf, p + 4)[0]
        if cid == target:
            return p + 8, csz
        if cid in (b"RIFF", b"LIST"):
            r = find_riff_chunk(buf, p + 12, p + 8 + csz, target)
            if r is not None:
                return r
        p += 8 + csz + (csz % 2)
    return None


def make_chunk(cid: bytes, payload: bytes) -> bytes:
    pad = b"\x00" if (len(payload) % 2 == 1) else b""
    return cid + struct.pack("<I", len(payload)) + payload + pad


def make_list(list_type: bytes, children: List[bytes]) -> bytes:
    body = list_type + b"".join(children)
    return make_chunk(b"LIST", body)


def cstr20(name: str) -> bytes:
    raw = name.encode("ascii", "ignore")[:19]
    return raw + b"\x00" * (20 - len(raw))


def parse_sf(sf_bytes: bytes) -> dict:
    def get(tag: bytes) -> bytes:
        loc = find_riff_chunk(sf_bytes, 0, len(sf_bytes), tag)
        if not loc:
            return b""
        return sf_bytes[loc[0] : loc[0] + loc[1]]

    phdr_raw = get(b"phdr")
    pbag_raw = get(b"pbag")
    pmod_raw = get(b"pmod")
    pgen_raw = get(b"pgen")
    inst_raw = get(b"inst")
    ibag_raw = get(b"ibag")
    imod_raw = get(b"imod")
    igen_raw = get(b"igen")
    shdr_raw = get(b"shdr")
    smpl_raw = get(b"smpl")

    phdrs = []
    for i in range(0, len(phdr_raw) - 38, 38):
        name = phdr_raw[i : i + 20].split(b"\x00", 1)[0].decode("latin1")
        preset, bank, pbag_idx, lib, genre, morph = struct.unpack_from("<HHHIII", phdr_raw, i + 20)
        phdrs.append({"name": name, "preset": preset, "bank": bank, "pbag": pbag_idx, "lib": lib, "genre": genre, "morph": morph})
    eop_pbag = struct.unpack_from("<H", phdr_raw, len(phdr_raw) - 38 + 24)[0]

    pbags = [struct.unpack_from("<HH", pbag_raw, i) for i in range(0, len(pbag_raw), 4)]
    pmods = [pmod_raw[i : i + 10] for i in range(0, len(pmod_raw), 10)]
    pgens = [struct.unpack_from("<HH", pgen_raw, i) for i in range(0, len(pgen_raw), 4)]

    insts = []
    for i in range(0, len(inst_raw) - 22, 22):
        name = inst_raw[i : i + 20].split(b"\x00", 1)[0].decode("latin1")
        ibag_idx = struct.unpack_from("<H", inst_raw, i + 20)[0]
        insts.append({"name": name, "ibag": ibag_idx})
    eoi_ibag = struct.unpack_from("<H", inst_raw, len(inst_raw) - 22 + 20)[0]

    ibags = [struct.unpack_from("<HH", ibag_raw, i) for i in range(0, len(ibag_raw), 4)]
    imods = [imod_raw[i : i + 10] for i in range(0, len(imod_raw), 10)]
    igens = [struct.unpack_from("<HH", igen_raw, i) for i in range(0, len(igen_raw), 4)]

    shdrs = []
    for i in range(0, len(shdr_raw) - 46, 46):
        name = shdr_raw[i : i + 20].split(b"\x00", 1)[0].decode("latin1")
        st, en, lst, len_, sr, op, pc, sl, stype = struct.unpack_from("<5IBbHH", shdr_raw, i + 20)
        shdrs.append({
            "name": name, "start": st, "end": en, "lstart": lst, "lend": len_,
            "sr": sr, "pitch": op, "corr": pc, "link": sl, "type": stype,
        })

    return {
        "smpl": bytearray(smpl_raw),
        "phdrs": phdrs, "eop_pbag": eop_pbag,
        "pbags": pbags, "pmods": pmods, "pgens": pgens,
        "insts": insts, "eoi_ibag": eoi_ibag,
        "ibags": ibags, "imods": imods, "igens": igens,
        "shdrs": shdrs,
    }


def parse_fl_dw_preset(fl_root: Path, rel_fst: str) -> List[dict]:
    """解析 DirectWave .fst 全部 zone，包含校准后的键区、根音、半音/音分微调、循环与采样路径。"""
    fst_path = fl_root / "Data" / "Patches" / "Packs" / "Instruments" / rel_fst
    b = fst_path.read_bytes()
    loc = find_dw_outer_tag1(b)
    if not loc:
        raise RuntimeError(f"无法定位 DirectWave tag=1: {fst_path}")
    subs = walk_dw_chunks(b, loc[0], loc[0] + loc[1])
    zones = []
    for tag, zo, zl in subs:
        if tag != 3:
            continue
        zc = {zt: b[cp : cp + cl] for zt, cp, cl in walk_dw_chunks(b, zo, zo + zl)}
        z500 = zc.get(500, b"")
        z502 = zc.get(502, b"")
        z503 = zc.get(503, b"")
        z504 = zc.get(504, b"")
        if len(z500) < 5 or not z502 or len(z503) < 32:
            continue

        root_key, low_key, high_key, low_vel, high_vel = z500[0], z500[1], z500[2], z500[3], z500[4]
        raw_path = z502.split(b"\x00", 1)[0].decode("latin1", "ignore")
        resolved = raw_path.replace("%FLStudioData%", str(fl_root / "Data"))
        wav_path = Path(resolved)
        if not wav_path.exists():
            bn = Path(raw_path.replace("\\", "/")).name
            hits = list(fst_path.parent.rglob(bn))
            if hits:
                wav_path = hits[0]
        if not wav_path.exists():
            continue

        u32 = struct.unpack_from("<8I", z503, 0)
        total_frames_hdr = u32[0]
        channels = 2 if u32[2] == 2 else 1
        sr_f = struct.unpack_from("<f", z503, 16)[0]
        sr = int(round(sr_f)) if 8000 <= sr_f <= 192000 else 44100
        loop_mode = u32[5]
        loop_start = u32[6]
        loop_end = u32[7]

        t_semi, t_fine = (0, 0)
        if len(z504) >= 6:
            t_semi, t_fine = struct.unpack_from("<bb", z504, 4)

        zones.append({
            "wav_path": str(wav_path),
            "root_key": int(root_key),
            "low_key": int(low_key),
            "high_key": int(high_key),
            "low_vel": int(low_vel),
            "high_vel": int(high_vel),
            "channels": channels,
            "sr": sr,
            "total_frames_hdr": total_frames_hdr,
            "loop_mode": loop_mode,
            "loop_start": loop_start,
            "loop_end": loop_end,
            "semi": int(t_semi),
            "fine": int(t_fine),
        })
    return zones


def extract_str_ensemble_zones(sf2_path: Path) -> List[dict]:
    """解析 FL Studio 原厂 STR_Ensemble.sf2（单乐器校准弦乐合奏）的采样与键区。"""
    if not sf2_path.exists():
        return []
    sf = parse_sf(sf2_path.read_bytes())
    if not sf["insts"]:
        return []
    inst0 = sf["insts"][0]
    ib_start = inst0["ibag"]
    ib_end = sf["insts"][1]["ibag"] if len(sf["insts"]) > 1 else sf["eoi_ibag"]

    zones = []
    smpl = bytes(sf["smpl"])
    for bi in range(ib_start, ib_end):
        g0 = sf["ibags"][bi][0]
        g1 = sf["ibags"][bi + 1][0] if bi + 1 < len(sf["ibags"]) else len(sf["igens"])
        gens = {op: val for op, val in sf["igens"][g0:g1]}
        if GEN_SAMPLE_ID not in gens:
            continue
        sid = gens[GEN_SAMPLE_ID]
        sh = sf["shdrs"][sid]
        kr = gens.get(GEN_KEY_RANGE, 0x7F00)
        low_key, high_key = kr & 0xFF, (kr >> 8) & 0xFF
        root_key = gens.get(GEN_OVERRIDING_ROOT_KEY, sh["pitch"])
        pan_raw = gens.get(GEN_PAN, 0)
        pan = struct.unpack("<h", struct.pack("<H", pan_raw))[0]
        loop_mode = gens.get(GEN_SAMPLE_MODES, 0)

        # SF2 16-bit PCM: sh.start/end 为采样点索引
        pcm = smpl[sh["start"] * 2 : sh["end"] * 2]
        n_frames = sh["end"] - sh["start"]
        lstart = max(0, sh["lstart"] - sh["start"])
        lend = max(lstart, sh["lend"] - sh["start"])
        ogg_bytes = encode_pcm16_to_ogg(pcm, sh["sr"])
        rms_db = measure_pcm_rms_db(pcm)
        zones.append({
            "name": sh["name"],
            "low_key": low_key,
            "high_key": high_key,
            "root_key": root_key,
            "corr": sh["corr"],
            "sr": sh["sr"],
            "frames": n_frames,
            "lstart": lstart,
            "lend": lend,
            "loop": (loop_mode & 1) == 1 and lend > lstart + 32,
            "pan": pan,
            "stype": 0x10 | (sh["type"] & 0x0F),
            "ogg": ogg_bytes,
            "rms_db": rms_db,
        })
    return zones


def build_merged_sf3(
    fl_root: Path,
    base_sf3_path: Path,
    out_sf3_path: Path,
    workers: int = 8,
) -> dict:
    if not base_sf3_path.exists():
        raise FileNotFoundError(f"缺少基底音库: {base_sf3_path}")

    base = parse_sf(base_sf3_path.read_bytes())

    # 1. 解析全部 25 套 FL Studio DirectWave 预设
    parsed_presets = []
    unique_tasks: Dict[str, dict] = {}
    for rel_fst, bank, preset_num, sf_name, cat in FL_DW_GM_MAP:
        fst_full = fl_root / "Data" / "Patches" / "Packs" / "Instruments" / rel_fst
        if not fst_full.exists():
            continue
        zones = parse_fl_dw_preset(fl_root, rel_fst)
        if not zones:
            continue
        for z in zones:
            k = z["wav_path"]
            if k not in unique_tasks:
                unique_tasks[k] = {"key": k, "wav_path": k, "channels": z["channels"], "sr": z["sr"]}
        parsed_presets.append({
            "rel": rel_fst,
            "bank": bank,
            "preset": preset_num,
            "name": sf_name,
            "category": cat,
            "zones": zones,
        })

    # 2. 并发将 FL Studio WAV (Ogg-in-WAV) 拆/转为标准 SF3 单声道 Vorbis 流
    encoded_map: Dict[str, dict] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(transcode_wav_to_sf3_streams, t) for t in unique_tasks.values()]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            encoded_map[res["key"]] = res

    # 3. 准备构建合并后的 SF3（完整保留基底 FluidR3Mono_GM.sf3 的未覆盖预置与鼓组）
    smpl = base["smpl"]
    shdrs = list(base["shdrs"])
    insts = list(base["insts"])
    # 剥离末尾哨兵，追加新表项后再重新封尾
    ibags = list(base["ibags"][:-1])
    imods = list(base["imods"][:-1])
    igens = list(base["igens"][:-1])

    # 索引基底预置：按 (bank, preset) 重建，避免破坏基底 pbag/pgen
    base_presets_expanded = []
    for idx, ph in enumerate(base["phdrs"]):
        pb0 = ph["pbag"]
        pb1 = base["phdrs"][idx + 1]["pbag"] if idx + 1 < len(base["phdrs"]) else base["eop_pbag"]
        bags = []
        for bi in range(pb0, pb1):
            g0, m0 = base["pbags"][bi]
            g1, m1 = base["pbags"][bi + 1]
            bags.append({
                "gens": base["pgens"][g0:g1],
                "mods": base["pmods"][m0:m1],
            })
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

    def u16_s16(val: int) -> int:
        return struct.unpack("<H", struct.pack("<h", max(-32768, min(32767, int(val)))))[0]

    # 覆盖表: (bank, preset) -> new preset dict
    fl_override_presets: Dict[Tuple[int, int], dict] = {}
    summary_instruments = []

    # 4. 写入 25 套 FL Studio DirectWave 乐器
    TARGET_RMS_DB = -17.5
    for p_idx, pr in enumerate(parsed_presets):
        zones = pr["zones"]
        cat = pr["category"]
        atk_tc, rel_tc = CATEGORY_ENV.get(cat, (-12000, -1400))

        # 按乐器活跃段中位 RMS 自动对齐增益（防止 Choir Ahh 过响或低音过轻）
        rms_vals = [encoded_map[z["wav_path"]]["rms_db"] for z in zones if z["wav_path"] in encoded_map]
        med_rms = float(np.median(rms_vals)) if rms_vals else TARGET_RMS_DB
        # SF2 initialAttenuation 单位：0.1 dB (centibels)，仅衰减不削波；偏小则保持 0
        atten_cb = int(round(max(0.0, min(220.0, (med_rms - TARGET_RMS_DB) * 10.0))))

        inst_id = len(insts)
        insts.append({"name": pr["name"][:19], "ibag": len(ibags)})

        # Global instrument zone（统一设置包络与响度均衡）
        global_gens = [
            (GEN_ATTACK_VOL_ENV, u16_s16(atk_tc)),
            (GEN_RELEASE_VOL_ENV, u16_s16(rel_tc)),
        ]
        if atten_cb > 0:
            global_gens.append((GEN_INIT_ATTEN, atten_cb))
        add_ibag(global_gens)

        zone_count = 0
        for zi, z in enumerate(zones):
            enc = encoded_map.get(z["wav_path"])
            if not enc:
                continue
            frames = enc["frames"]
            # 判断是否启用循环（DirectWave loop_mode 2/3）
            use_loop = False
            lstart, lend = 0, max(0, frames - 1)
            if z["loop_mode"] in (2, 3) and frames > 2048:
                ls = min(z["loop_start"], frames - 512)
                le = min(z["loop_end"] if z["loop_end"] > 0 else frames - 1, frames - 1)
                # Choir Ahh/Ooh 的 loop_start=0 时略避开前 25% 起音，避免循环时重复起音抽吸
                if cat == "choir" and ls < 2048 and frames > 16000:
                    ls = int(frames * 0.28)
                    le = int(frames * 0.92)
                if le > ls + 256:
                    use_loop = True
                    lstart, lend = ls, le

            kr_val = (z["low_key"] & 0xFF) | ((z["high_key"] & 0xFF) << 8)
            vr_val = (z["low_vel"] & 0xFF) | ((z["high_vel"] & 0xFF) << 8)
            sname = f"FL{p_idx:02d}_{zi:02d}"

            def emit_zone_bag(sid: int, pan_val: Optional[int]):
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
                sid = append_sample(
                    sname, enc["ogg_l"], frames, lstart, lend, 44100,
                    z["root_key"], z["fine"], 0, 0x11,
                )
                emit_zone_bag(sid, None)
            else:
                sid_l = len(shdrs)
                sid_r = sid_l + 1
                append_sample(
                    sname + "L", enc["ogg_l"], frames, lstart, lend, 44100,
                    z["root_key"], z["fine"], sid_r, 0x14,
                )
                append_sample(
                    sname + "R", enc["ogg_r"], frames, lstart, lend, 44100,
                    z["root_key"], z["fine"], sid_l, 0x12,
                )
                emit_zone_bag(sid_l, -500)
                emit_zone_bag(sid_r, 500)
            zone_count += 1

        fl_override_presets[(pr["bank"], pr["preset"])] = {
            "name": pr["name"][:19],
            "preset": pr["preset"],
            "bank": pr["bank"],
            "lib": 0,
            "genre": 0,
            "morph": 0,
            "bags": [{"gens": [(GEN_INSTRUMENT, inst_id)], "mods": []}],
        }
        summary_instruments.append({
            "name": pr["name"],
            "source": pr["rel"],
            "bank": pr["bank"],
            "program": pr["preset"],
            "zones": zone_count,
            "rmsDb": round(med_rms, 1),
            "attenDb": round(atten_cb / 10.0, 1),
        })

    # 5. 追加 FL Studio 原厂 STR_Ensemble.sf2 -> Bank 0, GM 49 (String Ensemble 2)
    str_sf2_path = fl_root / "Data" / "Patches" / "Soundfonts" / "STR_Ensemble.sf2"
    str_zones = extract_str_ensemble_zones(str_sf2_path)
    if str_zones:
        med_rms = float(np.median([z["rms_db"] for z in str_zones]))
        atten_cb = int(round(max(0.0, min(220.0, (med_rms - TARGET_RMS_DB) * 10.0))))
        inst_id = len(insts)
        insts.append({"name": "FL STR Ensemble", "ibag": len(ibags)})
        g_gens = [(GEN_ATTACK_VOL_ENV, u16_s16(-4600)), (GEN_RELEASE_VOL_ENV, u16_s16(-1000))]
        if atten_cb > 0:
            g_gens.append((GEN_INIT_ATTEN, atten_cb))
        add_ibag(g_gens)
        for zi, z in enumerate(str_zones):
            sid = append_sample(
                f"FLSE_{zi:02d}", z["ogg"], z["frames"], z["lstart"], z["lend"],
                z["sr"], z["root_key"], z["corr"], 0, 0x11,
            )
            kr_val = (z["low_key"] & 0xFF) | ((z["high_key"] & 0xFF) << 8)
            zg = [(GEN_KEY_RANGE, kr_val)]
            if z["pan"] != 0:
                zg.append((GEN_PAN, u16_s16(z["pan"])))
            if z["loop"]:
                zg.append((GEN_SAMPLE_MODES, 1))
            zg.append((GEN_OVERRIDING_ROOT_KEY, z["root_key"]))
            zg.append((GEN_SAMPLE_ID, sid))
            add_ibag(zg)

        fl_override_presets[(0, 49)] = {
            "name": "FL STR Ensemble",
            "preset": 49,
            "bank": 0,
            "lib": 0,
            "genre": 0,
            "morph": 0,
            "bags": [{"gens": [(GEN_INSTRUMENT, inst_id)], "mods": []}],
        }
        summary_instruments.append({
            "name": "FL STR Ensemble",
            "source": r"Soundfonts\STR_Ensemble.sf2",
            "bank": 0,
            "program": 49,
            "zones": len(str_zones),
            "rmsDb": round(med_rms, 1),
            "attenDb": round(atten_cb / 10.0, 1),
        })

    # 6. 合并预置表并按 (bank, preset) 严格排序（SF2/SF3 规范要求）
    merged_map = {(p["bank"], p["preset"]): p for p in base_presets_expanded}
    merged_map.update(fl_override_presets)
    merged_presets = sorted(merged_map.values(), key=lambda x: (x["bank"], x["preset"]))

    # 重建 phdr / pbag / pmod / pgen
    out_phdr = bytearray()
    out_pbag = bytearray()
    out_pmod = bytearray()
    out_pgen = bytearray()
    pbag_cnt = 0
    pmod_cnt = 0
    pgen_cnt = 0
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
    # 封尾哨兵 EOP / pbag / pmod / pgen
    out_phdr += cstr20("EOP") + struct.pack("<HHHIII", 0, 0, pbag_cnt, 0, 0, 0)
    out_pbag += struct.pack("<HH", pgen_cnt, pmod_cnt)
    out_pmod += b"\x00" * 10
    out_pgen += struct.pack("<HH", 0, 0)

    # 重建 inst / ibag / imod / igen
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

    # 重建 shdr
    out_shdr = bytearray()
    for sh in shdrs:
        out_shdr += cstr20(sh["name"]) + struct.pack(
            "<5IBbHH",
            sh["start"], sh["end"], sh["lstart"], sh["lend"], sh["sr"],
            sh["pitch"], sh["corr"], sh["link"], sh["type"],
        )
    out_shdr += cstr20("EOS") + struct.pack("<5IBbHH", 0, 0, 0, 0, 0, 0, 0, 0, 0)

    # 构造标准 SF3 v3.1 INFO / sdta / pdta
    def zstr(s: str) -> bytes:
        b = s.encode("ascii", "ignore") + b"\x00"
        if len(b) % 2 == 1:
            b += b"\x00"
        return b

    info_list = make_list(b"INFO", [
        make_chunk(b"ifil", struct.pack("<HH", 3, 1)),
        make_chunk(b"isng", zstr("EMU8000")),
        make_chunk(b"INAM", zstr("FL Studio 2026 Packs (GM)")),
        make_chunk(b"ISFT", zstr("Astra Score Studio FL Bridge")),
        make_chunk(b"ICMT", zstr("Calibrated FL Studio 2026 DirectWave Packs + STR_Ensemble overlaid on FluidR3 GM.")),
    ])
    sdta_list = make_list(b"sdta", [make_chunk(b"smpl", bytes(smpl))])
    pdta_list = make_list(b"pdta", [
        make_chunk(b"phdr", bytes(out_phdr)),
        make_chunk(b"pbag", bytes(out_pbag)),
        make_chunk(b"pmod", bytes(out_pmod)),
        make_chunk(b"pgen", bytes(out_pgen)),
        make_chunk(b"inst", bytes(out_inst)),
        make_chunk(b"ibag", out_ibag),
        make_chunk(b"imod", out_imod),
        make_chunk(b"igen", out_igen),
        make_chunk(b"shdr", bytes(out_shdr)),
    ])

    body = b"sfbk" + info_list + sdta_list + pdta_list
    final_sf3 = b"RIFF" + struct.pack("<I", len(body)) + body

    # 原子落盘
    out_sf3_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_sf3_path.with_suffix(".sf3.part")
    tmp_path.write_bytes(final_sf3)
    os.replace(tmp_path, out_sf3_path)

    return {
        "ok": True,
        "flRoot": str(fl_root),
        "outputFile": str(out_sf3_path),
        "sizeBytes": len(final_sf3),
        "sizeMB": round(len(final_sf3) / (1024 * 1024), 2),
        "flInstrumentCount": len(summary_instruments),
        "totalPresets": len(merged_presets),
        "totalSamples": len(shdrs),
        "instruments": summary_instruments,
    }


def main():
    ap = argparse.ArgumentParser(description="Compile FL Studio 2026 Packs into Astra Score Studio SF3")
    ap.add_argument("--fl-root", default=None, help="FL Studio installation root")
    ap.add_argument("--base", default=None, help="Base GM SF3 path")
    ap.add_argument("--out", default=None, help="Output SF3 path")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--json", action="store_true", help="Output JSON summary")
    args = ap.parse_args()

    script_dir = Path(__file__).resolve().parent
    project_root = script_dir.parent
    fl_root = find_fl_root(args.fl_root)
    if not fl_root:
        err = {"ok": False, "error": "未在本机检测到 FL Studio 安装目录（可通过环境变量 FL_STUDIO_DIR 指定）"}
        print(json.dumps(err, ensure_ascii=False) if args.json else err["error"], file=sys.stderr)
        sys.exit(1)

    base_sf3 = Path(args.base) if args.base else (project_root / "soundfonts" / "FluidR3Mono_GM.sf3")
    out_sf3 = Path(args.out) if args.out else (project_root / "soundfonts" / "FL-Studio-2026-GM.sf3")

    res = build_merged_sf3(fl_root, base_sf3, out_sf3, workers=args.workers)
    if args.json:
        print(json.dumps(res, ensure_ascii=False))
    else:
        print(
            f"[FL->SF3 OK] {out_sf3.name} ({res['sizeMB']} MB) | "
            f"FL Instruments={res['flInstrumentCount']} | Total GM Presets={res['totalPresets']} | Samples={res['totalSamples']}"
        )
        for ins in res["instruments"]:
            print(
                f"  B{ins['bank']:03d}:P{ins['program']:03d}  {ins['name']:18s} "
                f"zones={ins['zones']:2d} rms={ins['rmsDb']:5.1f}dB atten={ins['attenDb']:4.1f}dB ({ins['source']})"
            )


if __name__ == "__main__":
    main()
