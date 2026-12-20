"""本机音频宿主的预设加载。仅在宿主主线程创建插件。"""
from __future__ import annotations

import threading
from typing import Any

import pedalboard
from pedalboard import VST3Plugin, load_plugin


def load_instrument(plugin_id: str, path: str) -> Any:
    """Kontakt 直接恢复整份状态，无需提前解析所有自动化旋钮的取值范围。"""
    if (plugin_id != "kontakt8" or getattr(pedalboard, "__version__", None) != "0.9.26"
            or threading.current_thread() is not threading.main_thread()):
        return load_plugin(path)

    # Pedalboard 0.9.26 由原生构造函数在基类调用这个钩子，即使传入空字典也会
    # 枚举数千个参数。只在本次主线程构造期间跳过空参数，其他版本和非空参数照常处理。
    hook = "__set_initial_parameter_values__"
    original = getattr(VST3Plugin, hook, None)
    if not callable(original) or hook in vars(VST3Plugin):
        return load_plugin(path)

    def initialize(plugin, parameter_values):
        if threading.current_thread() is threading.main_thread() and (
            parameter_values is None or isinstance(parameter_values, dict) and not parameter_values
        ):
            return
        return original(plugin, parameter_values)

    try:
        setattr(VST3Plugin, hook, initialize)
        try:
            # 本机已采集的 Kontakt 状态由调用者紧接着恢复，缩短空实例的默认等待。
            return load_plugin(path, initialization_timeout=0.15)
        finally:
            delattr(VST3Plugin, hook)
    except (ImportError, RuntimeError, TypeError, AttributeError):
        # 兼容初始化较慢的插件版本以及不支持短等待的旧版加载器。
        return load_plugin(path)


def apply_state(plugin: Any, data: bytes) -> None:
    # 使用原始状态属性的写入器，避免通用 __setattr__ 将 raw_state 当作自动化参数查找。
    prop = getattr(type(plugin), "raw_state", None)
    if isinstance(prop, property) and prop.fset is not None:
        prop.__set__(plugin, data)
    else:
        plugin.raw_state = data
