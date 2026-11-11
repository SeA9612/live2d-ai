# pipeline.judge 판정: 잡음 환청("말해 잠깐만", 낮은 logprob)은 버리고 정지하지 않는다. 실제 정지 말은 그대로.
import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "voice"))
from voice_core.pipeline import Pipeline  # noqa: E402


class FakeSTT:
    model = object()

    def set_names(self, names):
        pass


def make():
    loop = asyncio.new_event_loop()
    p = Pipeline(FakeSTT(), lambda m: None, loop)
    p.set_names(["히요리"])
    p.mic_on = True
    return p, loop


def r(text, lp, nsp=0.0):
    return {"text": text, "avg_logprob": lp, "no_speech_prob": nsp, "ms": 100}


class Judge(unittest.TestCase):
    def setUp(self):
        self.p, self.loop = make()
        self.info = {"seg_id": "s-1", "during_tts": True}

    def tearDown(self):
        self.p.pool.shutdown(wait=False)
        self.loop.close()

    def j(self, res, kind="final", ms=900):
        return self.p.judge(res, kind, self.info, 0, 0.0, ms, 16 * ms)

    def test_noise_hallucination_dropped(self):
        for text, lp in [("말해 잠깐만", -1.688), ("말해", -1.591), ("잠깐만", -1.62)]:
            m = self.j(r(text, lp))
            self.assertEqual(m["filtered"], "hotword_hallucination", text)
            self.assertFalse(m["flags"]["is_stop_keyword"], text)

    def test_low_conf_never_stops(self):
        m = self.j(r("그만 말해", -1.6))
        self.assertFalse(m["flags"]["is_stop_keyword"])

    def test_real_stop_kept(self):
        # 재검증 02 실제 값 중 가장 낮은 logprob(-0.993) 포함
        for text, lp in [("그만 말해", -0.021), ("그만 말해", -0.993), ("잠깐만", -0.605), ("잠깐만요", -0.04),
                         ("그만 말해줘", -0.927), ("말 그만해", -0.402)]:
            m = self.j(r(text, lp))
            self.assertTrue(m["flags"]["is_stop_keyword"], text)
            self.assertIsNone(m["filtered"], text)

    def test_addressed_variants(self):
        self.info["during_tts"] = False
        self.assertTrue(self.j(r("희요리 비켜줘", -0.2))["flags"]["addressed"])
        self.assertFalse(self.j(r("비켜줘", -0.2))["flags"]["addressed"])


if __name__ == "__main__":
    unittest.main()
