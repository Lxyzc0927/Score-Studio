# -*- coding: utf-8 -*-
"""
Astra Score Studio — 独立可见的 Kontakt 8 / VST3 音色采集窗口进程（使用 pythonw.exe 运行）

设计目的：
1. 与实时音频宿主 vst_host.py 完全进程隔离：打开 Kontakt 8 原生界面挑选新音色时，
   绝不阻塞主音频线程、绝不会导致页面播谱或弹 88 键静音/卡死。
2. 通过 pythonw.exe + windowsHide=false + Win32 前台激活辅助线程，确保 Kontakt 8 窗口
   100% 可见地弹出到屏幕前台（不再受子进程 windowsHide 隐藏影响）。
3. 用户在 Kontakt 8 窗口中双击加载任意音色并关闭窗口后，自动将有效 raw_state 落盘为
   .k8state，同时写出 JSON 结果报告供 vst-bridge.mjs 自动注册为永久「直出」音色。
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import sys
import threading
import time
from pathlib import Path

from pedalboard import load_plugin

DEFAULT_PLUGIN_PATHS = {
    "kontakt8": r"C:\Program Files\Common Files\VST3\Kontakt 8.vst3",
    "agml": r"C:\Program Files\Common Files\VST3\AGML.vst3\Contents\x86_64-win\AGML.vst3",
    "abpl": r"C:\Program Files\Common Files\VST3\ABPL.vst3\Contents\x86_64-win\ABPL.vst3",
}


def bring_plugin_window_to_front(stop_event: threading.Event, pid: int) -> None:
    """后台轻轮询 12 秒，一旦本进程创建了 JUCE/Kontakt 可见窗口即强制 SW_SHOW 并置顶一次。"""
    if sys.platform != "win32":
        return
    user32 = ctypes.windll.user32
    EnumWindows = user32.EnumWindows
    EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    GetWindowThreadProcessId = user32.GetWindowThreadProcessId
    GetWindowTextLengthW = user32.GetWindowTextLengthW
    ShowWindow = user32.ShowWindow
    SetForegroundWindow = user32.SetForegroundWindow

    brought = False
    deadline = time.time() + 45.0
    while not stop_event.is_set() and time.time() < deadline and not brought:
        found = []

        def cb(hwnd, _lparam):
            wpid = ctypes.c_ulong(0)
            GetWindowThreadProcessId(hwnd, ctypes.byref(wpid))
            if wpid.value == pid and GetWindowTextLengthW(hwnd) > 0:
                found.append(hwnd)
            return True

        try:
            EnumWindows(EnumWindowsProc(cb), 0)
            if found:
                for hw in found:
                    ShowWindow(hw, 9)  # SW_RESTORE
                    ShowWindow(hw, 5)  # SW_SHOW
                    SetForegroundWindow(hw)
                brought = True
                break
        except Exception:
            pass
        time.sleep(0.35)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--plugin-id", default="kontakt8")
    ap.add_argument("--plugin-path", default="")
    ap.add_argument("--save-path", required=True)
    ap.add_argument("--result-path", required=True)
    ap.add_argument("--preset-name", default="")
    ap.add_argument("--initial-state", default="")
    args = ap.parse_args()

    result_path = Path(args.result_path)
    save_path = Path(args.save_path)
    result = {
        "ok": False,
        "pluginId": args.plugin_id,
        "presetName": args.preset_name,
        "savePath": str(save_path),
        "sizeBytes": 0,
        "changed": False,
        "error": "",
    }

    stop_ev = threading.Event()
    try:
        p_path = args.plugin_path or DEFAULT_PLUGIN_PATHS.get(args.plugin_id, "")
        if not p_path or not Path(p_path).exists():
            raise FileNotFoundError(f"未找到 VST3 插件: {p_path}")

        plugin = load_plugin(p_path)
        initial_raw = plugin.raw_state
        if args.initial_state and Path(args.initial_state).is_file():
            try:
                from vst_host import wrap_icomponent_as_vc2

                vc2 = wrap_icomponent_as_vc2(initial_raw, Path(args.initial_state).read_bytes())
                plugin.raw_state = vc2
                initial_raw = plugin.raw_state
            except Exception:
                pass

        fg_thread = threading.Thread(
            target=bring_plugin_window_to_front,
            args=(stop_ev, os.getpid()),
            daemon=True,
        )
        fg_thread.start()

        plugin.show_editor()
        stop_ev.set()

        final_raw = plugin.raw_state
        changed = final_raw != initial_raw and len(final_raw) > 256
        if changed:
            save_path.parent.mkdir(parents=True, exist_ok=True)
            save_path.write_bytes(final_raw)
            result["sizeBytes"] = len(final_raw)
            result["changed"] = True
        result["ok"] = True
    except Exception as err:
        stop_ev.set()
        result["error"] = str(err)
    finally:
        result_path.parent.mkdir(parents=True, exist_ok=True)
        result_path.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
