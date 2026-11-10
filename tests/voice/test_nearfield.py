# 근거리 음성 판정(B-05) 계산 단위 테스트. 오디오 장치·모델 없이 합성 신호와 가짜 VAD만 쓴다.
# 실행: voice\.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests\voice -p "test_*.py"
import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "voice"))
from voice_core import nearfield as N  # noqa: E402
from voice_core.vad import Segmenter, CHUNK, SR  # noqa: E402


def tone(db, n, seed=0):
    """RMS가 db dBFS인 잡음 신호."""
    rng = np.random.default_rng(seed)
    x = rng.standard_normal(n).astype(np.float32)
    x *= (10 ** (db / 20.0)) / float(np.sqrt(np.mean(x.astype(np.float64) ** 2)))
    return x


class Level(unittest.TestCase):
    def test_rms_dbfs(self):
        self.assertAlmostEqual(N.rms_dbfs(tone(-20, 16000)), -20.0, places=3)
        self.assertEqual(N.rms_dbfs(np.zeros(512, dtype=np.float32)), N.FLOOR_DB)
        self.assertEqual(N.rms_dbfs(np.zeros(0, dtype=np.float32)), N.FLOOR_DB)
        # 정현파 진폭 1 → -3.01 dBFS
        s = np.sin(np.arange(16000) * 2 * math.pi * 440 / SR).astype(np.float32)
        self.assertAlmostEqual(N.rms_dbfs(s), -3.01, places=1)

    def test_power_mean_leans_loud(self):
        self.assertAlmostEqual(N.power_mean_db([-20, -20]), -20.0, places=6)
        m = N.power_mean_db([-20, -40])
        self.assertTrue(-23.1 < m < -22.9, m)      # 산술평균(-30)보다 큰 쪽
        self.assertEqual(N.power_mean_db([]), N.FLOOR_DB)

    def test_noise_floor_fast_down_slow_up(self):
        nf = N.NoiseFloor()
        nf.update(-50)
        for _ in range(10):
            nf.update(-30)                           # 잠깐 커져도 천천히 오름
        self.assertLess(nf.db, -45)
        for _ in range(10):
            nf.update(-60)                           # 조용해지면 빠르게 내려감
        self.assertLess(nf.db, -58)
        nf.reset()
        self.assertIsNone(nf.db)


class Calibration(unittest.TestCase):
    def test_median(self):
        self.assertEqual(N.median([3, 1, 2]), 2)
        self.assertEqual(N.median([4, 1, 2, 3]), 2.5)
        self.assertIsNone(N.median([]))

    def test_reference_needs_min_samples(self):
        self.assertEqual(N.reference_dbfs([-20] * (N.MIN_CALIB - 1)), (N.DEFAULT_REF_DBFS, False))
        self.assertEqual(N.reference_dbfs([-20, -22, -24, -60, -21]), (-22.0, True))   # 중앙값: 이상값에 강함

    def test_clean_history(self):
        h = N.clean_history([-20, "x", None, True, float("nan"), 5, -120, -30.5] + [-25] * 40)
        self.assertEqual(len(h), N.MAX_CALIB)
        self.assertTrue(all(isinstance(v, float) and -90 <= v <= 0 for v in h))
        self.assertEqual(N.clean_history([-20, "x", -30.5]), [-20.0, -30.5])


class Score(unittest.TestCase):
    def test_threshold(self):
        self.assertAlmostEqual(N.threshold(0.5), 0.5)
        self.assertAlmostEqual(N.threshold(0), 0.8)
        self.assertAlmostEqual(N.threshold(1), 0.2)
        self.assertAlmostEqual(N.threshold(7), 0.2)   # 범위 밖은 자름

    def test_score_bounds_and_parts(self):
        s = N.score(-28, -60, -28)                   # 평소 음량·잡음 32dB 아래
        self.assertEqual(s["level_score"], 1.0)
        self.assertEqual(s["snr_score"], 1.0)
        self.assertEqual(s["score"], 1.0)
        s = N.score(-50, -45, -28)                   # 작고 잡음보다 작음
        self.assertEqual(s["score"], 0.0)
        s = N.score(-34, -47, -28)                   # 평소보다 6dB 작음(0.5), SNR 13dB(0.5)
        self.assertAlmostEqual(s["level_score"], 0.5)
        self.assertAlmostEqual(s["snr_score"], 0.5)
        self.assertAlmostEqual(s["score"], 0.5)
        self.assertEqual(N.score(-28, None, -28)["snr_score"], 0.5)   # 잡음 바닥 모름 → 중립

    def test_monotonic(self):
        prev = -1
        for db in range(-60, 0, 2):
            sc = N.score(db, -55, -28)["score"]
            self.assertGreaterEqual(sc, prev)
            prev = sc

    def test_near_vs_far_scenarios(self):
        nf = N.NearField()
        nf.configure({"history": [-24, -25, -23, -26, -24], "sensitivity": 0.5})
        near = nf.judge({"speech_dbfs": -25, "noise_dbfs": -55, "speech_frames": 20})
        tv = nf.judge({"speech_dbfs": -40, "noise_dbfs": -47, "speech_frames": 20})     # 멀리서 들리는 TV 말소리
        self.assertTrue(near["near"])
        self.assertTrue(near["calibrated"])
        self.assertEqual(near["ref_dbfs"], -24.0)
        self.assertFalse(tv["near"])
        self.assertLess(tv["score"], 0.3)

    def test_calibration_shifts_reference(self):
        quiet_user = N.NearField()
        quiet_user.configure({"history": [-38, -37, -39, -38, -38]})
        loud_ref = N.NearField()
        lvl = {"speech_dbfs": -38, "noise_dbfs": -50, "speech_frames": 10}
        self.assertTrue(quiet_user.judge(lvl)["near"])          # 평소 작게 말하는 사용자 → 근거리
        self.assertFalse(loud_ref.judge(lvl)["near"])           # 보정 없으면 기본 기준(-28)으로 작음

    def test_sensitivity(self):
        lvl = {"speech_dbfs": -33, "noise_dbfs": -45, "speech_frames": 10}
        lo, hi = N.NearField(), N.NearField()
        lo.configure({"sensitivity": 0.0})
        hi.configure({"sensitivity": 1.0})
        self.assertFalse(lo.judge(lvl)["near"])
        self.assertTrue(hi.judge(lvl)["near"])

    def test_no_level(self):
        nf = N.NearField()
        self.assertEqual(nf.judge(None), {"near": False, "score": 0.0, "basis": "none"})
        self.assertEqual(nf.judge({"speech_dbfs": -20, "speech_frames": 0})["basis"], "none")


class FakeVad:
    """진폭이 문턱보다 크면 음성으로 보는 가짜 VAD(모델 불필요)."""

    def __init__(self, th_db=-45):
        self.th = th_db

    def reset(self):
        pass

    def prob(self, chunk):
        return 0.9 if N.rms_dbfs(chunk) > self.th else 0.05


class SegmenterLevel(unittest.TestCase):
    def run_seg(self, speech_db, noise_db, wipe_between=False):
        seg = Segmenter(FakeVad(), end_silence_ms=300)
        ev = []
        ev += seg.feed(tone(noise_db, CHUNK * 30, 1))       # 약 1초 잡음
        if wipe_between:
            seg.wipe()
        ev += seg.feed(tone(speech_db, CHUNK * 25, 2))      # 0.8초 말
        ev += seg.feed(tone(noise_db, CHUNK * 20, 3))       # 끝 무음
        ends = [e for e in ev if e[0] == "end"]
        self.assertEqual(len(ends), 1)
        return ends[0][1]["level"]

    def test_level_and_noise_floor(self):
        lv = self.run_seg(-22, -60)
        self.assertAlmostEqual(lv["speech_dbfs"], -22, delta=0.5)
        self.assertAlmostEqual(lv["noise_dbfs"], -60, delta=1.0)
        self.assertGreaterEqual(lv["speech_frames"], 24)
        j = N.NearField().judge(lv)
        self.assertTrue(j["near"])
        self.assertAlmostEqual(j["snr_db"], 38, delta=1.5)

    def test_wipe_forgets_noise_floor(self):
        lv = self.run_seg(-22, -60, wipe_between=True)
        self.assertIsNone(lv["noise_dbfs"])                 # 마이크 끔·epoch 변경 → 숫자도 초기화


if __name__ == "__main__":
    unittest.main()
