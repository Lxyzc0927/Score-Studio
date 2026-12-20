# -*- coding: utf-8 -*-
"""
Astra Score Studio — Kontakt 8 本机全量音色库自动采集工具（基于 Windows OLE IDropTarget）

原理：
- 启动单个 Kontakt 8.vst3 编辑窗口，利用 Qt6 子窗口注册的原生 OleDropTargetInterface，
  在主 STA 线程通过 SetTimer 回调依次向 Kontakt 8 机架投递全部 .nki / .nkm / .nksn 文件。
- 每加载完一个音色即读取 100% 原厂合法的 plugin.raw_state 原子落盘为 .k8state，
  随后重置空状态继续下一个，全程零鼠标抢占、零人工点击，并支持分批与断点续传。
- 本批采集完毕关闭窗口后，自动无头加载每个新采集的 .k8state 试弹 [36, 48, 60, 72] 验声并写入 index.json。
"""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
import sys
import threading
import time
import numpy as np
from pedalboard import load_plugin

K8_VST3_PATH = r"C:\Program Files\Common Files\VST3\Kontakt 8.vst3"
ROOT_DIR = Path(r"C:\Score Studio")
CAPTURED_DIR = ROOT_DIR / "data" / "vst-presets" / "kontakt8" / "captured"
INDEX_PATH = CAPTURED_DIR / "index.json"

KONTAKT_LIBRARY_ROOTS = [
    {
        "id": "tfo",
        "name": "The Free Orchestra",
        "groupPrefix": "Kontakt · The Free Orchestra",
        "dir": r"C:\Users\Public\Documents\The Free Orchestra\Snapshots",
        "exts": {".nksn"},
    },
    {
        "id": "piano-uno",
        "name": "Piano Uno",
        "groupPrefix": "Kontakt · Piano Uno",
        "dir": r"C:\Program Files\Common Files\Native Instruments\Kontakt 8\Content\Presets\Piano Uno\Instruments",
        "exts": {".nki"},
    },
    {
        "id": "kfs2-inst",
        "name": "Kontakt Factory Selection 2",
        "groupPrefix": "Kontakt · Factory Selection 2",
        "dir": r"C:\Users\Public\Documents\Kontakt Factory Selection 2 Library\Instruments",
        "exts": {".nki"},
    },
    {
        "id": "kfs2-multi",
        "name": "Kontakt Factory Selection 2 Multis",
        "groupPrefix": "Kontakt · Factory Selection 2 合奏",
        "dir": r"C:\Users\Public\Documents\Kontakt Factory Selection 2 Library\Multis",
        "exts": {".nkm"},
    },
    {
        "id": "krimh",
        "name": "Krimh Drums Free",
        "groupPrefix": "Kontakt · Krimh Drums Free",
        "dir": r"C:\Users\Public\Documents\Krimh Drums Free\Instruments",
        "exts": {".nki"},
    },
]

# Win32 / Shell32 / OLE 64 位安全声明
user32 = ctypes.windll.user32
shell32 = ctypes.windll.shell32

user32.GetPropW.argtypes = [wintypes.HWND, wintypes.LPCWSTR]
user32.GetPropW.restype = ctypes.c_void_p
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostMessageW.restype = wintypes.BOOL
user32.SetTimer.argtypes = [wintypes.HWND, ctypes.c_size_t, wintypes.UINT, ctypes.c_void_p]
user32.SetTimer.restype = ctypes.c_size_t
user32.KillTimer.argtypes = [wintypes.HWND, ctypes.c_size_t]
user32.KillTimer.restype = wintypes.BOOL
user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
user32.GetWindowRect.restype = wintypes.BOOL

shell32.ILCreateFromPathW.argtypes = [wintypes.LPCWSTR]
shell32.ILCreateFromPathW.restype = ctypes.c_void_p
shell32.ILFree.argtypes = [ctypes.c_void_p]
shell32.ILFree.restype = None


class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wintypes.DWORD),
        ("Data2", wintypes.WORD),
        ("Data3", wintypes.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]


IID_IShellFolder = GUID(0x000214E6, 0x0000, 0x0000, (ctypes.c_ubyte * 8)(0xC0, 0, 0, 0, 0, 0, 0, 0x46))
IID_IDataObject = GUID(0x0000010E, 0x0000, 0x0000, (ctypes.c_ubyte * 8)(0xC0, 0, 0, 0, 0, 0, 0, 0x46))

shell32.SHBindToParent.argtypes = [
    ctypes.c_void_p,
    ctypes.POINTER(GUID),
    ctypes.POINTER(ctypes.c_void_p),
    ctypes.POINTER(ctypes.c_void_p),
]
shell32.SHBindToParent.restype = ctypes.HRESULT


def com_vtable_fn(obj_ptr: int, index: int, restype, *argtypes):
    vtbl = ctypes.cast(obj_ptr, ctypes.POINTER(ctypes.c_void_p))[0]
    fn_addr = ctypes.cast(vtbl, ctypes.POINTER(ctypes.c_void_p))[index]
    return ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(fn_addr)


def com_release(obj_ptr: int) -> None:
    if obj_ptr:
        com_vtable_fn(obj_ptr, 2, wintypes.ULONG)(obj_ptr)


def create_file_data_object(filepath: str) -> int:
    pidl = shell32.ILCreateFromPathW(filepath)
    if not pidl:
        raise RuntimeError(f"ILCreateFromPathW 失败: {filepath}")
    try:
        psf = ctypes.c_void_p()
        child_pidl = ctypes.c_void_p()
        hr = shell32.SHBindToParent(pidl, ctypes.byref(IID_IShellFolder), ctypes.byref(psf), ctypes.byref(child_pidl))
        if hr != 0:
            raise RuntimeError(f"SHBindToParent 失败 hr={hr:#x}")
        try:
            get_ui = com_vtable_fn(
                psf.value,
                10,
                ctypes.HRESULT,
                wintypes.HWND,
                wintypes.UINT,
                ctypes.POINTER(ctypes.c_void_p),
                ctypes.POINTER(GUID),
                ctypes.POINTER(wintypes.UINT),
                ctypes.POINTER(ctypes.c_void_p),
            )
            apidl = (ctypes.c_void_p * 1)(child_pidl.value)
            pdo = ctypes.c_void_p()
            hr2 = get_ui(psf.value, 0, 1, apidl, ctypes.byref(IID_IDataObject), None, ctypes.byref(pdo))
            if hr2 != 0:
                raise RuntimeError(f"GetUIObjectOf 失败 hr={hr2:#x}")
            return int(pdo.value)
        finally:
            com_release(psf.value)
    finally:
        shell32.ILFree(pidl)


def ole_drop_file(drop_target_ptr: int, filepath: str, screen_x: int, screen_y: int) -> bool:
    pdo = create_file_data_object(filepath)
    try:
        pt64 = ctypes.c_int64((screen_y << 32) | (screen_x & 0xFFFFFFFF))
        eff = wintypes.DWORD(1 | 2 | 4)
        drag_enter = com_vtable_fn(
            drop_target_ptr, 3, ctypes.HRESULT, ctypes.c_void_p, wintypes.DWORD, ctypes.c_int64, ctypes.POINTER(wintypes.DWORD)
        )
        drag_over = com_vtable_fn(
            drop_target_ptr, 4, ctypes.HRESULT, wintypes.DWORD, ctypes.c_int64, ctypes.POINTER(wintypes.DWORD)
        )
        drop_fn = com_vtable_fn(
            drop_target_ptr, 6, ctypes.HRESULT, ctypes.c_void_p, wintypes.DWORD, ctypes.c_int64, ctypes.POINTER(wintypes.DWORD)
        )
        drag_enter(drop_target_ptr, pdo, 1, pt64, ctypes.byref(eff))
        eff.value = 1 | 2 | 4
        drag_over(drop_target_ptr, 1, pt64, ctypes.byref(eff))
        eff.value = 1 | 2 | 4
        hr3 = drop_fn(drop_target_ptr, pdo, 0, pt64, ctypes.byref(eff))
        return hr3 == 0
    finally:
        com_release(pdo)


def slugify(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return s[:72] or "preset"


def clean_kontakt_label(raw_name: str) -> str:
    s = re.sub(r"\.(nki|nkm|nksn)$", "", raw_name, flags=re.I).strip()
    s = re.sub(r"^ProjectSAM\s*-\s*TFO\s*1\s*-\s*(?:Instr|Multi)\s*-\s*", "", s, flags=re.I)
    return s.strip()


def scan_all_library_items() -> list[dict]:
    items: list[dict] = []
    for lib in KONTAKT_LIBRARY_ROOTS:
        root = Path(lib["dir"])
        if not root.exists():
            continue
        files: list[Path] = []
        for dp, _, fns in os.walk(root):
            for fn in fns:
                if fn.startswith("."):
                    continue
                if os.path.splitext(fn)[1].lower() in lib["exts"]:
                    files.append(Path(dp) / fn)
        files.sort(key=lambda p: str(p).lower())
        for fp in files:
            rel = fp.relative_to(root)
            rel_dir = "" if str(rel.parent) == "." else str(rel.parent).replace("\\", " / ")
            clean = clean_kontakt_label(fp.name)
            sub_slug = slugify(str(rel.with_suffix("")))
            preset_id = f"k8lib-{lib['id']}-{sub_slug}"
            file_name = f"{lib['id']}__{sub_slug}.k8state"
            group = lib["groupPrefix"]
            if lib["id"] == "kfs2-inst" and rel_dir:
                group = f"{lib['groupPrefix']} · {rel_dir}"
            elif lib["id"] == "tfo" and " - Multi - " in fp.name:
                group = f"{lib['groupPrefix']} · 合奏"
            items.append(
                {
                    "id": preset_id,
                    "libId": lib["id"],
                    "library": lib["name"],
                    "group": group,
                    "subDir": rel_dir,
                    "name": clean,
                    "rawFileName": fp.name,
                    "ext": fp.suffix.lower().lstrip("."),
                    "sourceFile": str(fp),
                    "stateFile": file_name,
                }
            )
    return items


def load_index() -> dict[str, dict]:
    if not INDEX_PATH.exists():
        return {}
    try:
        data = json.loads(INDEX_PATH.read_text(encoding="utf-8"))
        entries = data.get("presets", []) if isinstance(data, dict) else []
        return {e["id"]: e for e in entries if isinstance(e, dict) and e.get("id")}
    except Exception:
        return {}


def save_index(by_id: dict[str, dict], all_items: list[dict]) -> None:
    CAPTURED_DIR.mkdir(parents=True, exist_ok=True)
    ordered = []
    seen = set()
    for it in all_items:
        if it["id"] in by_id:
            ordered.append(by_id[it["id"]])
            seen.add(it["id"])
    for k, v in by_id.items():
        if k not in seen:
            ordered.append(v)
    tmp = INDEX_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"count": len(ordered), "presets": ordered}, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(INDEX_PATH)


def find_kontakt_hwnds(pid: int) -> tuple[int | None, int | None]:
    top_hwnd = None
    qt_hwnd = None

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def cb_top(hwnd, _lp):
        nonlocal top_hwnd
        p = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
        if p.value == pid and user32.IsWindowVisible(hwnd):
            cls = ctypes.create_unicode_buffer(256)
            user32.GetClassNameW(hwnd, cls, 256)
            if "JUCE" in cls.value:
                top_hwnd = hwnd
        return True

    user32.EnumWindows(cb_top, 0)
    if top_hwnd:

        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def cb_ch(hwnd, _lp):
            nonlocal qt_hwnd
            buf = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(hwnd, buf, 256)
            if "Kontakt" in buf.value:
                qt_hwnd = hwnd
            return True

        user32.EnumChildWindows(top_hwnd, cb_ch, 0)
    return top_hwnd, qt_hwnd


def verify_states_headless(pl, entries: list[dict]) -> None:
    """无头验证采集到的 .k8state 在多音域 [36, 48, 60, 72] 是否真实发声。"""
    print(f"\n=== 开始无头验声 ({len(entries)} 个音色) ===", flush=True)
    ok_cnt = 0
    for idx, ent in enumerate(entries, 1):
        sf = CAPTURED_DIR / ent["stateFile"]
        if not sf.exists():
            continue
        raw = sf.read_bytes()
        try:
            pl.raw_state = raw
            best_peak = 0.0
            best_note = 60
            # 先测 C4(60)，若鼓组/低音无声再测 C2(36)、C3(48)、C5(72)
            for note in (60, 36, 48, 72, 40):
                msgs = [(bytes([0x90, note, 112]), 0.02), (bytes([0x80, note, 0]), 0.28)]
                audio = pl(msgs, duration=0.34, sample_rate=44100, num_channels=2, reset=True)
                pk = float(np.max(np.abs(audio)))
                if pk > best_peak:
                    best_peak = pk
                    best_note = note
                if best_peak >= 0.015:
                    break
            ent["verifiedPeak"] = round(best_peak, 4)
            ent["verifiedNote"] = best_note
            ent["verified"] = best_peak >= 0.001
            if ent["verified"]:
                ok_cnt += 1
            print(f"  [验声 {idx}/{len(entries)}] {ent['name']:38s} peak={best_peak:.4f} (n{best_note})", flush=True)
        except Exception as e:
            ent["verifiedPeak"] = 0.0
            ent["verified"] = False
            ent["verifyError"] = str(e)
            print(f"  [验声失败 {idx}/{len(entries)}] {ent['name']}: {e}", flush=True)
    print(f"=== 本批验声完成: {ok_cnt}/{len(entries)} 发声通过 ===", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=32, help="本次最多采集的未完成音色数")
    ap.add_argument("--retry-failed", action="store_true", help="重试之前未通过验声或失败的项")
    ap.add_argument("--verify-only", action="store_true", help="仅对已采集但未验声的项执行无头验声")
    ap.add_argument("--no-verify", action="store_true", help="采集阶段先不验声，等全量采集完统一批量验声")
    ap.add_argument("--min-wait", type=float, default=0.75, help="拖放后最短等待秒数")
    ap.add_argument("--max-wait", type=float, default=9.5, help="单个音色最长等待秒数")
    args = ap.parse_args()

    CAPTURED_DIR.mkdir(parents=True, exist_ok=True)
    all_items = scan_all_library_items()
    by_id = load_index()

    todo = []
    for it in all_items:
        sf = CAPTURED_DIR / it["stateFile"]
        rec = by_id.get(it["id"])
        already_ok = (
            sf.exists()
            and sf.stat().st_size > 8000
            and rec is not None
            and (rec.get("verified") is True or (not args.retry_failed and rec.get("sizeBytes", 0) > 8000))
        )
        if not already_ok:
            todo.append(it)

    print(f"Kontakt 8 磁盘音色总数: {len(all_items)} | 已就绪: {len(all_items) - len(todo)} | 待采集: {len(todo)}", flush=True)

    if args.verify_only:
        unverified = [by_id[it["id"]] for it in all_items if it["id"] in by_id and not by_id[it["id"]].get("verified")]
        if not unverified:
            print("所有已采集音色均已验声通过！", flush=True)
            return
        pl = load_plugin(K8_VST3_PATH)
        verify_states_headless(pl, unverified[: args.limit])
        save_index(by_id, all_items)
        return

    batch = todo[: args.limit]
    if not batch:
        print("全部 107 个 Kontakt 8 音色均已采集完成！", flush=True)
        return

    print(f"本批计划采集: {len(batch)} 个音色（首个: {batch[0]['name']} -> 末个: {batch[-1]['name']}）", flush=True)
    t_load0 = time.time()
    pl = load_plugin(K8_VST3_PATH)
    empty_state = pl.raw_state
    empty_len = len(empty_state)
    print(f"Kontakt 8 加载耗时 {time.time() - t_load0:.2f}s (empty_state={empty_len} B)", flush=True)

    pid = os.getpid()
    captured_this_batch: list[dict] = []

    sm = {
        "idx": 0,
        "phase": "init",
        "t0": 0.0,
        "top": None,
        "qt": None,
        "drop_ptr": None,
        "last_len": 0,
        "stable_ticks": 0,
    }
    TIMER_PROC = ctypes.WINFUNCTYPE(None, wintypes.HWND, wintypes.UINT, ctypes.c_size_t, wintypes.DWORD)

    def finish_editor():
        if sm["top"]:
            user32.KillTimer(sm["top"], 9012)
            user32.PostMessageW(sm["top"], 0x0010, 0, 0)
        sm["phase"] = "done"

    def on_timer(_hwnd, _msg, _tid, _dwtime):
        try:
            if sm["phase"] == "drop":
                if sm["idx"] >= len(batch):
                    finish_editor()
                    return
                it = batch[sm["idx"]]
                rect = wintypes.RECT()
                user32.GetWindowRect(sm["qt"], ctypes.byref(rect))
                cx = rect.left + int((rect.right - rect.left) * 0.72)
                cy = rect.top + int((rect.bottom - rect.top) * 0.50)
                print(f"[{sm['idx']+1}/{len(batch)}] 采集: {it['library']} / {it['name']} ({it['ext']})", flush=True)
                ole_drop_file(sm["drop_ptr"], it["sourceFile"], cx, cy)
                sm["t0"] = time.time()
                sm["last_len"] = empty_len
                sm["stable_ticks"] = 0
                sm["phase"] = "wait_load"

            elif sm["phase"] == "wait_load":
                dt = time.time() - sm["t0"]
                cur = pl.raw_state
                clen = len(cur)
                loaded = clen > empty_len + 300 and cur != empty_state
                if loaded:
                    if clen == sm["last_len"]:
                        sm["stable_ticks"] += 1
                    else:
                        sm["last_len"] = clen
                        sm["stable_ticks"] = 0
                else:
                    sm["last_len"] = clen
                    sm["stable_ticks"] = 0

                # 稳定 2 拍 (~0.3s) 且满 min_wait，或者超时 max_wait
                if (loaded and dt >= args.min_wait and sm["stable_ticks"] >= 2) or dt >= args.max_wait:
                    it = batch[sm["idx"]]
                    if loaded:
                        out_path = CAPTURED_DIR / it["stateFile"]
                        tmp_path = out_path.with_suffix(".k8state.tmp")
                        tmp_path.write_bytes(cur)
                        tmp_path.replace(out_path)
                        rec = {
                            **it,
                            "sizeBytes": clen,
                            "capturedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
                            "verified": False,
                            "verifiedPeak": 0.0,
                        }
                        by_id[it["id"]] = rec
                        captured_this_batch.append(rec)
                        save_index(by_id, all_items)
                        print(f"    -> 已保存 {it['stateFile']} ({clen:,} B, {dt:.1f}s)", flush=True)
                    else:
                        print(f"    -> [超时未变化] {it['name']} (len={clen} B, {dt:.1f}s)", flush=True)
                    sm["idx"] += 1
                    if sm["idx"] >= len(batch):
                        finish_editor()
                        return
                    # 重置回空机架
                    pl.raw_state = empty_state
                    sm["t0"] = time.time()
                    sm["phase"] = "wait_clear"

            elif sm["phase"] == "wait_clear":
                dt = time.time() - sm["t0"]
                cur_len = len(pl.raw_state)
                if (cur_len <= empty_len + 256 and dt >= 0.35) or dt >= 2.2:
                    sm["phase"] = "drop"
        except Exception as err:
            import traceback
            traceback.print_exc()
            sys.stdout.flush()
            finish_editor()

    timer_cb_ref = TIMER_PROC(on_timer)

    def starter():
        for _ in range(50):
            time.sleep(0.35)
            top, qt = find_kontakt_hwnds(pid)
            if top and qt:
                time.sleep(2.2)
                dp = user32.GetPropW(qt, "OleDropTargetInterface")
                if not dp:
                    user32.PostMessageW(top, 0x0010, 0, 0)
                    return
                sm["top"] = top
                sm["qt"] = qt
                sm["drop_ptr"] = dp
                sm["phase"] = "drop"
                user32.SetTimer(top, 9012, 150, ctypes.cast(timer_cb_ref, ctypes.c_void_p))
                return
        print("等待 Kontakt 8 窗口超时!", flush=True)
        os._exit(1)

    threading.Thread(target=starter, daemon=True).start()
    pl.show_editor()

    if captured_this_batch and not args.no_verify:
        verify_states_headless(pl, captured_this_batch)
        save_index(by_id, all_items)

    done_count = sum(1 for it in all_items if (CAPTURED_DIR / it["stateFile"]).exists() and (CAPTURED_DIR / it["stateFile"]).stat().st_size > 8000)
    print(f"\n本批结束！总进度: {done_count}/{len(all_items)}", flush=True)


if __name__ == "__main__":
    main()
