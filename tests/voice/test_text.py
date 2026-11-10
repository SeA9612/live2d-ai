# 정지 키워드·이름 호출·에코 판정 단위 테스트.
# 실행: voice\.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests\voice -p "test_*.py"
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "voice"))
from voice_core import text as T  # noqa: E402


class StopKeyword(unittest.TestCase):
    def test_hits(self):
        for s in ["그만 말해", "그만 말해.", "그만말해요", "그만해", "잠깐만", "잠깐만요!", "잠깐만 "]:
            self.assertIsNotNone(T.match_stop(s, 1.0), s)

    def test_short_only_when_short(self):
        self.assertIsNotNone(T.match_stop("그만", 0.8))
        self.assertIsNone(T.match_stop("그만", 2.0))
        self.assertIsNone(T.match_stop("잠깐", 0.8, allow_short=False))

    def test_misses(self):
        for s in ["그런데 말이야", "잠깐 생각해 볼게", "그만큼 좋았어", "오늘 날씨 어때", "말해 봐",
                  "그 만화 재밌어", "감사합니다", "히요리야 오늘 뭐 했어?",
                  "어제 친구랑 그만두는 얘기를 오래 했는데 결국 계속 다니기로 했어"]:
            self.assertIsNone(T.match_stop(s, 1.5), s)


class Addressed(unittest.TestCase):
    names = T.name_variants("히요리")

    def test_yes(self):
        for s in ["히요리야 지금 몇 시야", "히요리 오늘 기분 어때", "근데 히요리씨", "히오리야 뭐해"]:
            self.assertTrue(T.is_addressed(s, self.names), s)

    def test_no(self):
        for s in ["오늘 날씨 좋다", "요리 하러 가야지", "히히"]:
            self.assertFalse(T.is_addressed(s, self.names), s)


class Echo(unittest.TestCase):
    tts = "오늘은 맑고 따뜻한 하루가 될 거예요. 산책하기 딱 좋은 날씨네요."

    def test_echo(self):
        self.assertGreaterEqual(T.echo_score("산책하기 딱 좋은 날씨네요", self.tts), T.ECHO_THRESHOLD)
        self.assertGreaterEqual(T.echo_score("오늘은 맑고 따뜻한 하루가", self.tts), T.ECHO_THRESHOLD)

    def test_not_echo(self):
        self.assertLess(T.echo_score("그만 말해", self.tts), T.ECHO_THRESHOLD)
        self.assertLess(T.echo_score("내일 회의 몇 시였지", self.tts), T.ECHO_THRESHOLD)


class Hallucination(unittest.TestCase):
    def test(self):
        self.assertTrue(T.is_hallucination("시청해 주셔서 감사합니다."))
        self.assertTrue(T.is_hallucination("감사합니다.", -1.6))
        self.assertFalse(T.is_hallucination("감사합니다.", -0.2))
        self.assertFalse(T.is_hallucination("오늘 정말 고마웠어"))


if __name__ == "__main__":
    unittest.main()
