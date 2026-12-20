"""用内存替身检查合奏清音，不加载本机插件或连接声卡。"""
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from vst_ensemble import Ensemble


class Plugin:
    def __init__(self):
        self.calls = []
        self.fail = False

    def __call__(self, events, *, reset, buffer_size, **kwargs):
        self.calls.append((reset, [tuple(data) for data, _ in events]))
        if self.fail:
            raise RuntimeError("模拟渲染失败")
        # 即使插件复位时吐出残响，宿主也应保证纯清音块静音。
        return np.full((2, buffer_size), 0.1, dtype=np.float32)


class IdleTests(unittest.TestCase):
    def setUp(self):
        self.specs = [dict(partId=f"P{i+1}", channel=i, presetId=str(i), volume=0.8)
                      for i in range(3)]
        self.engine = Ensemble(lambda spec: Plugin(), 48000, 512)
        self.engine.configure("first", self.specs, 1.0)
        self.voice = self.engine.parts["P1"]
        self.plugin = self.voice.plugin

    def test_unplayed_and_cancelled_notes_do_not_wake_plugins(self):
        self.engine.stop()
        self.engine.mix()
        self.voice.receive([0x90, 60, 90])
        self.voice.receive([0xB0, 64, 127])
        self.engine.stop()
        self.engine.configure("next", self.specs, 1.0)
        self.assertFalse(self.engine.mix().any())
        self.assertIs(self.engine.parts["P1"].plugin, self.plugin)
        self.assertFalse(self.voice.pending or self.voice.held or self.voice.pedal)
        self.assertTrue(all(not v.plugin.calls for v in self.engine.parts.values()))

    def test_repeated_stop_resets_only_the_voice_that_received_midi(self):
        self.voice.receive([0x90, 60, 90])
        self.assertTrue(self.engine.mix().any())
        self.engine.stop()
        self.voice.receive([0x90, 62, 90])
        self.engine.stop()
        self.engine.configure("next", self.specs, 1.0)
        self.assertFalse(self.engine.mix().any())
        self.engine.stop()
        self.engine.mix()
        self.assertEqual([reset for reset, _ in self.plugin.calls], [False, True])
        self.assertIn((0x80, 60, 0), self.plugin.calls[-1][1])
        self.assertNotIn((0x90, 62, 90), self.plugin.calls[-1][1])
        self.assertFalse(self.engine.parts["P2"].plugin.calls)

    def test_control_and_bend_require_cleanup_even_after_the_tail_ends(self):
        for message in ([0xB0, 11, 64], [0xB0, 64, 127], [0xE0, 64, 91]):
            with self.subTest(message=message):
                self.plugin.calls.clear()
                self.voice.receive(message)
                # 用低采样率让整个尾音窗口在一个测试块内走完。
                self.voice.render(512, 64)
                self.engine.stop()
                self.assertFalse(self.engine.mix().any())
                self.engine.stop()
                self.engine.mix()
                self.assertEqual([reset for reset, _ in self.plugin.calls], [False, True])

    def test_new_note_survives_reset_in_same_block_and_can_be_stopped(self):
        self.voice.receive([0x90, 60, 90])
        self.engine.mix()
        self.engine.stop()
        self.voice.receive([0x90, 67, 90])
        self.assertTrue(self.engine.mix().any())
        self.assertEqual(self.plugin.calls[-1][1][-1], (0x90, 67, 90))
        self.engine.stop()
        self.assertFalse(self.engine.mix().any())
        self.engine.stop()
        self.engine.mix()
        self.assertEqual([reset for reset, _ in self.plugin.calls], [False, True, True])

    def test_failed_reset_is_not_mistaken_for_success(self):
        self.voice.receive([0x90, 60, 90])
        self.engine.mix()
        self.engine.stop()
        self.plugin.fail = True
        self.assertFalse(self.engine.mix().any())
        self.assertIn("模拟渲染失败", self.engine.last_error)
        self.plugin.fail = False
        self.engine.stop()
        self.assertFalse(self.engine.mix().any())
        self.engine.stop()
        self.engine.mix()
        self.assertEqual([reset for reset, _ in self.plugin.calls], [False, True, True])

    def test_failed_reconfiguration_keeps_the_previous_voice_playing(self):
        def fail(spec):
            raise RuntimeError("模拟加载失败")

        self.voice.receive([0x90, 60, 90])
        self.engine.mix()
        self.engine.load = fail
        changed = [*self.specs[:-1], dict(self.specs[-1], presetId="missing")]
        with self.assertRaisesRegex(RuntimeError, "模拟加载失败"):
            self.engine.configure("bad", changed, 0.5)
        self.assertEqual(self.engine.token, "first")
        self.assertTrue(self.engine.mix().any())
        self.assertEqual([reset for reset, _ in self.plugin.calls], [False, False])
        self.engine.stop()
        self.assertFalse(self.engine.mix().any())
        self.assertTrue(self.plugin.calls[-1][0])


if __name__ == "__main__":
    unittest.main()
