"""用轻量替身验证加载过程，不连接插件、声卡或本机服务。"""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import vst_loader


class ParameterMixin:
    def __set_initial_parameter_values__(self, values):
        self.scanned.append(values)

    def __setattr__(self, key, value):
        if key == "raw_state":
            self.scanned.append(key)
        super().__setattr__(key, value)


class Plugin(ParameterMixin):
    def __init__(self):
        self.scanned = []

    @property
    def raw_state(self):
        return self._state

    @raw_state.setter
    def raw_state(self, data):
        if not data:
            raise ValueError("空预设")
        self._state = data


class LoaderTests(unittest.TestCase):
    def setUp(self):
        self.loads = []
        self.plugin = Plugin()
        mock_type = patch.object(vst_loader, "VST3Plugin", Plugin)
        mock_loader = patch.object(vst_loader, "load_plugin", self.create)
        version = patch.object(vst_loader.pedalboard, "__version__", "0.9.26", create=True)
        version.start()
        self.addCleanup(version.stop)
        mock_type.start()
        mock_loader.start()
        self.addCleanup(mock_type.stop)
        self.addCleanup(mock_loader.stop)

    def create(self, path, **kwargs):
        self.loads.append((path, kwargs))
        self.plugin.__set_initial_parameter_values__({})
        return self.plugin

    def test_only_empty_initial_parameters_are_skipped(self):
        def load(path, **kwargs):
            child = self.create(path, **kwargs)
            child.__set_initial_parameter_values__({"mix": 1})
            return child
        with patch.object(vst_loader, "load_plugin", load):
            plugin = vst_loader.load_instrument("kontakt8", "synth")
        self.assertEqual(plugin.scanned, [{"mix": 1}])
        self.assertLess(self.loads[0][1]["initialization_timeout"], 1)
        self.assertNotIn("__set_initial_parameter_values__", vars(Plugin))
        plugin.__set_initial_parameter_values__({})
        self.assertEqual(plugin.scanned[-1], {})

    def test_state_uses_native_setter_without_rescanning(self):
        vst_loader.apply_state(self.plugin, b"stored")
        self.assertEqual(self.plugin.raw_state, b"stored")
        self.assertEqual(self.plugin.scanned, [])
        with self.assertRaises(ValueError):
            vst_loader.apply_state(self.plugin, b"")

    def test_other_plugins_keep_normal_initialization(self):
        plugin = vst_loader.load_instrument("agml", "guitar")
        self.assertEqual(self.loads, [("guitar", {})])
        self.assertEqual(plugin.scanned, [{}])

    def test_unknown_versions_use_the_installed_loader_unchanged(self):
        with patch.object(vst_loader.pedalboard, "__version__", "other"):
            vst_loader.load_instrument("kontakt8", "synth")
        self.assertEqual(self.loads, [("synth", {})])
        self.assertEqual(self.plugin.scanned, [{}])

    def test_initialization_failure_restores_hook_before_normal_retry(self):
        def load(path, **opts):
            if opts:
                raise RuntimeError("加载尚未完成")
            return self.create(path)
        with patch.object(vst_loader, "load_plugin", load):
            plugin = vst_loader.load_instrument("kontakt8", "synth")
        self.assertEqual(plugin.scanned, [{}])
        self.assertNotIn("__set_initial_parameter_values__", vars(Plugin))
        with patch.object(vst_loader, "load_plugin", side_effect=ImportError("文件不存在")):
            with self.assertRaises(ImportError):
                vst_loader.load_instrument("kontakt8", "missing")
        self.assertNotIn("__set_initial_parameter_values__", vars(Plugin))


if __name__ == "__main__":
    unittest.main()
