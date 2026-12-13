#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Astra Score Studio — 本地音频/视频声学特征分析器（FFmpeg + NumPy + SciPy）
用于将用户上传的音频/视频解码并提取：
- 时长、采样率、估计速度 (BPM) 与拍长
- 调性估计（Krumhansl-Schmuckler 色度相关性 -> fifths & mode）
- 逐小节响度与建议力度 (pp..ff)、主和弦估计、低音区 (<C4) 与高音区 (>=C4) 显著音高、密集度
- 结构段落候选切分点
输出紧凑的 JSON 文件，供后端 OpenAI 兼容模型（如 gpt-6.3-astra）进行多乐器高质量扒谱编配。
"""

import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from scipy.io import wavfile
from scipy.signal import find_peaks

NOTE_NAMES_SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
NOTE_NAMES_FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]

# 大调 / 小调五度圈查表（按根音 pitch class 0..11）
MAJOR_FIFTHS = {0: 0, 1: -5, 2: 2, 3: -3, 4: 4, 5: -1, 6: 6, 7: 1, 8: -4, 9: 3, 10: -2, 11: 5}
MINOR_FIFTHS = {0: -3, 1: 4, 2: -1, 3: 6, 4: 1, 5: -4, 6: 3, 7: -2, 8: 5, 9: 0, 10: -5, 11: 2}

# Krumhansl-Schmuckler 调性轮廓
KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

CHORD_TEMPLATES = []
for _pc in range(12):
    _maj = np.zeros(12)
    _maj[_pc] = 1.2
    _maj[(_pc + 4) % 12] = 1.0
    _maj[(_pc + 7) % 12] = 1.0
    CHORD_TEMPLATES.append((NOTE_NAMES_SHARP[_pc], _maj / np.linalg.norm(_maj)))

    _min = np.zeros(12)
    _min[_pc] = 1.2
    _min[(_pc + 3) % 12] = 1.0
    _min[(_pc + 7) % 12] = 1.0
    CHORD_TEMPLATES.append((NOTE_NAMES_SHARP[_pc] + "m", _min / np.linalg.norm(_min)))


def midi_to_name(midi: int, fifths: int = 0) -> str:
    table = NOTE_NAMES_FLAT if fifths < 0 else NOTE_NAMES_SHARP
    octave = (midi // 12) - 1
    return f"{table[midi % 12]}{octave}"


def probe_audio_tags(input_path: str):
    """使用 ffprobe 提取音频内嵌元数据与编码参数（缺失时安全返回空字典）"""
    cmd = [
        "ffprobe",
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        input_path,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        if proc.returncode != 0 or not proc.stdout.strip():
            return {}
        info = json.loads(proc.stdout)
    except Exception:
        return {}

    fmt = info.get("format") or {}
    raw_tags = fmt.get("tags") or {}
    tags = {}
    for k, v in raw_tags.items():
        lk = str(k).strip().lower()
        sv = str(v).strip()
        if not sv:
            continue
        if lk in ("title", "artist", "album", "album_artist", "composer", "date", "genre"):
            tags[lk] = sv[:160]

    audio_stream = next((s for s in (info.get("streams") or []) if s.get("codec_type") == "audio"), {})
    out = {}
    if tags:
        out["tags"] = tags
    if audio_stream.get("codec_name"):
        out["codec"] = str(audio_stream["codec_name"])
    if audio_stream.get("channels"):
        out["channels"] = int(audio_stream["channels"])
    if audio_stream.get("sample_rate"):
        try:
            out["sourceSampleRate"] = int(audio_stream["sample_rate"])
        except Exception:
            pass
    if fmt.get("bit_rate"):
        try:
            out["bitrateKbps"] = round(int(fmt["bit_rate"]) / 1000.0)
        except Exception:
            pass
    return out


def decode_audio_to_wav(input_path: str, max_seconds: float = 420.0):
    """使用 FFmpeg 将任意音视频转为单声道 22050Hz 16-bit WAV"""
    tmp_fd, tmp_wav = tempfile.mkstemp(suffix=".wav", prefix="astra_dsp_")
    os.close(tmp_fd)
    cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-i",
        input_path,
        "-t",
        str(max_seconds),
        "-ac",
        "1",
        "-ar",
        "22050",
        "-f",
        "wav",
        tmp_wav,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        try:
            os.unlink(tmp_wav)
        except OSError:
            pass
        raise RuntimeError(f"FFmpeg 解码失败: {proc.stderr.strip() or proc.returncode}")

    sr, data = wavfile.read(tmp_wav)
    try:
        os.unlink(tmp_wav)
    except OSError:
        pass

    if data.ndim > 1:
        data = data.mean(axis=1)
    if data.dtype == np.int16:
        samples = data.astype(np.float32) / 32768.0
    elif data.dtype == np.int32:
        samples = data.astype(np.float32) / 2147483648.0
    else:
        samples = data.astype(np.float32)
    return sr, samples


def compute_stft_mag(samples: np.ndarray, sr: int, n_fft: int = 4096, hop: int = 512):
    if len(samples) < n_fft:
        samples = np.pad(samples, (0, n_fft - len(samples)))
    n_frames = 1 + (len(samples) - n_fft) // hop
    shape = (n_frames, n_fft)
    strides = (samples.strides[0] * hop, samples.strides[0])
    frames = np.lib.stride_tricks.as_strided(samples, shape=shape, strides=strides)
    window = np.hanning(n_fft).astype(np.float32)
    spec = np.abs(np.fft.rfft(frames * window, axis=1))
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    times = np.arange(n_frames) * (hop / sr)
    return freqs, times, spec


def build_midi_filterbank(freqs: np.ndarray, midi_min: int = 28, midi_max: int = 96):
    """构建频率 -> MIDI 音高 (28..96) 的高斯加权映射矩阵"""
    midi_nums = np.arange(midi_min, midi_max + 1)
    n_notes = len(midi_nums)
    mat = np.zeros((n_notes, len(freqs)), dtype=np.float32)
    for idx, m in enumerate(midi_nums):
        f0 = 440.0 * (2.0 ** ((m - 69) / 12.0))
        bw = max(1.8, f0 * 0.024)
        mask = np.abs(freqs - f0) <= (3.0 * bw)
        if np.any(mask):
            w = np.exp(-0.5 * ((freqs[mask] - f0) / bw) ** 2)
            mat[idx, mask] = w / (w.sum() + 1e-8)
    return midi_nums, mat


def estimate_tempo(spec: np.ndarray, sr: int, hop: int):
    """基于频谱通量 (Spectral Flux) 自相关估计 BPM"""
    log_spec = np.log1p(spec * 10.0)
    flux = np.maximum(0.0, np.diff(log_spec, axis=0)).sum(axis=1)
    if len(flux) < 16 or np.max(flux) < 1e-6:
        return 76.0, flux

    flux_norm = flux - np.mean(flux)
    ac = np.correlate(flux_norm, flux_norm, mode="full")[len(flux_norm) - 1 :]
    fps = sr / hop
    min_lag = max(1, int(round(fps * 60.0 / 168.0)))
    max_lag = min(len(ac) - 1, int(round(fps * 60.0 / 50.0)))
    if max_lag <= min_lag:
        return 76.0, flux

    window_ac = ac[min_lag : max_lag + 1].copy()
    # 对偏中庸钢琴/流行速度 (60..130 BPM) 加轻微高斯先验，减少倍频/半频误判
    lags = np.arange(min_lag, max_lag + 1)
    bpms = 60.0 * fps / lags
    prior = np.exp(-0.5 * ((np.log2(bpms / 88.0)) / 0.65) ** 2)
    best_idx = int(np.argmax(window_ac * prior))
    best_bpm = float(bpms[best_idx])
    return round(best_bpm, 1), flux


def estimate_key(chroma_total: np.ndarray):
    if np.sum(chroma_total) < 1e-9:
        return {"fifths": 0, "mode": "major", "name": "C major", "confidence": 0.0}

    best_score = -2.0
    best_pc = 0
    best_mode = "major"
    for pc in range(12):
        rot = np.roll(chroma_total, -pc)
        c_maj = float(np.corrcoef(rot, KS_MAJOR)[0, 1])
        c_min = float(np.corrcoef(rot, KS_MINOR)[0, 1])
        if c_maj > best_score:
            best_score = c_maj
            best_pc = pc
            best_mode = "major"
        if c_min > best_score:
            best_score = c_min
            best_pc = pc
            best_mode = "minor"

    fifths = MAJOR_FIFTHS[best_pc] if best_mode == "major" else MINOR_FIFTHS[best_pc]
    root_name = (NOTE_NAMES_FLAT if fifths < 0 else NOTE_NAMES_SHARP)[best_pc]
    return {
        "fifths": int(fifths),
        "mode": best_mode,
        "name": f"{root_name} {best_mode}",
        "confidence": round(max(0.0, min(1.0, (best_score + 1.0) / 2.0)), 3),
    }


def detect_chord(chroma_vec: np.ndarray) -> str:
    norm = float(np.linalg.norm(chroma_vec))
    if norm < 1e-6:
        return "N.C."
    unit = chroma_vec / norm
    best_name = "C"
    best_sim = -1.0
    for name, tmpl in CHORD_TEMPLATES:
        sim = float(np.dot(unit, tmpl))
        if sim > best_sim:
            best_sim = sim
            best_name = name
    return best_name


def rms_to_dynamic(rms_ratio: float) -> str:
    if rms_ratio < 0.12:
        return "pp"
    if rms_ratio < 0.28:
        return "p"
    if rms_ratio < 0.45:
        return "mp"
    if rms_ratio < 0.65:
        return "mf"
    if rms_ratio < 0.84:
        return "f"
    return "ff"


def analyze_audio(input_path: str, max_measures: int = 160):
    media_info = probe_audio_tags(input_path)
    sr, samples = decode_audio_to_wav(input_path)
    duration = len(samples) / float(sr)

    freqs, times, spec = compute_stft_mag(samples, sr, n_fft=4096, hop=512)
    midi_nums, fb = build_midi_filterbank(freqs, midi_min=28, midi_max=96)
    piano_roll = spec @ fb.T  # shape: (n_frames, n_notes)

    # 频谱质心、高频能量占比与瞬态特征（辅助判断乐器编制与是否存在鼓点）
    spec_sum = spec.sum(axis=1) + 1e-8
    centroid_frames = (spec @ freqs) / spec_sum
    mean_centroid = float(np.median(centroid_frames)) if len(centroid_frames) > 0 else 1000.0
    high_freq_mask = freqs >= 4000.0
    low_freq_mask = (freqs >= 40.0) & (freqs <= 250.0)
    high_ratio = float(spec[:, high_freq_mask].sum() / (spec.sum() + 1e-8))
    low_ratio = float(spec[:, low_freq_mask].sum() / (spec.sum() + 1e-8))

    # 构建 12 维色度矩阵
    chroma_frames = np.zeros((piano_roll.shape[0], 12), dtype=np.float32)
    for idx, m in enumerate(midi_nums):
        chroma_frames[:, m % 12] += piano_roll[:, idx]

    bpm, flux = estimate_tempo(spec, sr, hop=512)
    key_info = estimate_key(chroma_frames.mean(axis=0))
    fifths = key_info["fifths"]

    beats_per_measure = 4
    sec_per_beat = 60.0 / max(40.0, bpm)
    sec_per_measure = sec_per_beat * beats_per_measure
    total_measures = max(1, min(max_measures, int(math.ceil(duration / sec_per_measure))))

    # 计算每小节 RMS、和弦、低音区与高音区主音符、起音密度
    measure_rms = []
    measure_raw = []
    detected_midi_set = []
    for m_idx in range(total_measures):
        t0 = m_idx * sec_per_measure
        t1 = min(duration, (m_idx + 1) * sec_per_measure)
        s0 = int(t0 * sr)
        s1 = max(s0 + 1, int(t1 * sr))
        seg = samples[s0:s1]
        rms = float(np.sqrt(np.mean(seg * seg) + 1e-12))
        measure_rms.append(rms)

        f_mask = (times >= t0) & (times < t1)
        if not np.any(f_mask):
            measure_raw.append((t0, t1, rms, "N.C.", [], [], 0))
            continue

        sub_chroma = chroma_frames[f_mask].mean(axis=0)
        chord = detect_chord(sub_chroma)

        # 拆成 4 拍子段，提取每拍最显著的低音 (MIDI < 60) 与高音 (MIDI >= 60)，并做轻度八度泛音去重
        bass_events = []
        melody_events = []
        bass_idx = midi_nums < 60
        treb_idx = midi_nums >= 60

        for b in range(beats_per_measure):
            bt0 = t0 + b * sec_per_beat
            bt1 = min(t1, bt0 + sec_per_beat)
            b_mask = (times >= bt0) & (times < bt1)
            if not np.any(b_mask):
                continue
            b_roll = piano_roll[b_mask].mean(axis=0).copy()
            peak_val = float(np.max(b_roll))
            if peak_val < 1e-4:
                continue

            # 轻度泛音抑制：若某音高恰为低八度强基音的 2 倍频且能量更弱，适当衰减避免泛音淹没主旋律
            suppressed = b_roll.copy()
            for k in range(12, len(suppressed)):
                if b_roll[k - 12] > b_roll[k] * 1.25:
                    suppressed[k] *= 0.62

            # 低音：取最显著的 1~2 个低音峰
            b_slice = suppressed[bass_idx]
            b_midis = midi_nums[bass_idx]
            if len(b_slice) > 0 and float(np.max(b_slice)) > peak_val * 0.22:
                b_max = float(np.max(b_slice))
                top_b = np.argsort(b_slice)[::-1][:2]
                picked_b = [int(b_midis[k]) for k in top_b if b_slice[k] > b_max * 0.52]
                if picked_b:
                    detected_midi_set.extend(picked_b)
                    bass_events.append({"beat": b, "pitches": [midi_to_name(m, fifths) for m in picked_b]})

            # 高音：取最显著的 1~3 个旋律/和声峰
            t_slice = suppressed[treb_idx]
            t_midis = midi_nums[treb_idx]
            if len(t_slice) > 0 and float(np.max(t_slice)) > peak_val * 0.22:
                t_max = float(np.max(t_slice))
                top_t = np.argsort(t_slice)[::-1][:3]
                picked_t = [int(t_midis[k]) for k in top_t if t_slice[k] > t_max * 0.48]
                if picked_t:
                    detected_midi_set.extend(picked_t)
                    melody_events.append({"beat": b, "pitches": [midi_to_name(m, fifths) for m in picked_t]})

        # 计算起音密度（用于判定密集跑动/高潮）
        flux_slice = flux[f_mask[:-1]] if len(flux) == len(times) - 1 else flux[:1]
        if len(flux_slice) > 3:
            thresh = float(np.mean(flux) + 0.65 * np.std(flux))
            peaks, _ = find_peaks(flux_slice, height=thresh, distance=3)
            onset_count = int(len(peaks))
        else:
            onset_count = 0

        measure_raw.append((t0, t1, rms, chord, bass_events, melody_events, onset_count))

    max_rms = max(measure_rms) if measure_rms else 1.0
    max_rms = max(max_rms, 1e-6)

    measures_out = []
    chord_counts = {}
    total_onsets = 0
    for idx, (t0, t1, rms, chord, bass_events, melody_events, onset_count) in enumerate(measure_raw):
        ratio = rms / max_rms
        total_onsets += onset_count
        if chord and chord != "N.C.":
            chord_counts[chord] = chord_counts.get(chord, 0) + 1
        density = "dense" if onset_count >= 10 else "moderate" if onset_count >= 5 else "sparse"
        measures_out.append(
            {
                "measure": idx + 1,
                "startSec": round(t0, 2),
                "endSec": round(t1, 2),
                "dynamic": rms_to_dynamic(ratio),
                "energyRatio": round(ratio, 3),
                "chord": chord,
                "onsetCount": onset_count,
                "density": density,
                "lh": bass_events,
                "rh": melody_events,
            }
        )

    # 基于小节总数与能量起伏生成更贴合音乐段落的结构建议
    sections = []
    if total_measures <= 8:
        sections.append({"name": "主题", "startMeasure": 1, "endMeasure": total_measures})
    else:
        ratios = [m["energyRatio"] for m in measures_out]
        peak_m = int(np.argmax(ratios)) + 1
        intro_end = min(8, max(2, total_measures // 7))
        outro_start = max(intro_end + 4, total_measures - min(8, max(2, total_measures // 7)) + 1)
        mid_len = outro_start - intro_end - 1
        a_end = intro_end + max(2, mid_len // 2)
        sections.append({"name": "前奏", "startMeasure": 1, "endMeasure": intro_end})
        sections.append({"name": "A段", "rehearsal": "A", "startMeasure": intro_end + 1, "endMeasure": a_end})
        if a_end + 1 < outro_start:
            b_label = "高潮/B段" if a_end < peak_m < outro_start else "B段"
            sections.append({"name": b_label, "rehearsal": "B", "startMeasure": a_end + 1, "endMeasure": outro_start - 1})
        sections.append({"name": "尾声", "rehearsal": "C", "startMeasure": outro_start, "endMeasure": total_measures})

    avg_onsets = total_onsets / max(1, total_measures)
    percussion_likely = bool(high_ratio > 0.14 and avg_onsets >= 6.5)
    if percussion_likely:
        texture_hint = "含明显高频瞬态与节奏打击层（倾向乐队/流行多乐器编配）"
    elif mean_centroid < 950:
        texture_hint = "频谱温润偏中低频（倾向钢琴独奏、大提琴或抒情器乐）"
    elif mean_centroid < 1750:
        texture_hint = "频谱均衡自然（倾向钢琴、木吉他或室内乐合奏）"
    else:
        texture_hint = "频谱明亮丰富（倾向弦乐、管乐、人声伴奏或亮色合成音色）"

    pitch_range = None
    if detected_midi_set:
        lo_m = int(np.percentile(detected_midi_set, 2))
        hi_m = int(np.percentile(detected_midi_set, 98))
        pitch_range = {
            "lowest": midi_to_name(lo_m, fifths),
            "highest": midi_to_name(hi_m, fifths),
            "minMidi": lo_m,
            "maxMidi": hi_m,
        }

    top_chords = [c for c, _ in sorted(chord_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:8]]

    result = {
        "sourceFile": os.path.basename(input_path),
        "sourceType": "audio",
        "durationSeconds": round(duration, 2),
        "sampleRate": int(sr),
        "estimatedBpm": bpm,
        "timeSignature": {"beats": beats_per_measure, "beatType": 4},
        "keySignature": key_info,
        "totalMeasures": total_measures,
        "pitchRange": pitch_range,
        "topChords": top_chords,
        "timbreProfile": {
            "spectralCentroidHz": round(mean_centroid, 1),
            "lowBandRatio": round(low_ratio, 3),
            "highBandRatio": round(high_ratio, 3),
            "avgOnsetsPerMeasure": round(avg_onsets, 2),
            "percussionLikely": percussion_likely,
            "textureHint": texture_hint,
        },
        "suggestedSections": sections,
        "measures": measures_out,
    }
    if media_info:
        result["mediaInfo"] = media_info
    return result


def main():
    if len(sys.argv) < 3:
        print("Usage: audio_analyzer.py <input_audio_path> <output_json_path>", file=sys.stderr)
        sys.exit(2)

    input_path = sys.argv[1]
    output_path = sys.argv[2]
    max_measures = int(sys.argv[3]) if len(sys.argv) > 3 else 160

    result = analyze_audio(input_path, max_measures=max_measures)
    Path(output_path).parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps({"ok": True, "totalMeasures": result["totalMeasures"], "bpm": result["estimatedBpm"], "key": result["keySignature"]["name"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
