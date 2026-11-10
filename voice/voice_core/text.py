# 한국어 문자열 정규화·자모 분해와 퍼지 판정(정지 키워드, 이름 호출, 자기 음성 의심).
import re
from rapidfuzz import fuzz

_CHO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"
_JUNG = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ"
_JONG = ["", "ㄱ", "ㄲ", "ㄳ", "ㄴ", "ㄵ", "ㄶ", "ㄷ", "ㄹ", "ㄺ", "ㄻ", "ㄼ", "ㄽ", "ㄾ",
         "ㄿ", "ㅀ", "ㅁ", "ㅂ", "ㅄ", "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ"]
_STRIP = re.compile(r"[\s\.,!?~…·'\"“”‘’\-_()\[\]{}:;]+")


def normalize(s: str) -> str:
    """공백·문장부호 제거, 소문자화."""
    return _STRIP.sub("", (s or "")).lower()


def to_jamo(s: str) -> str:
    """완성형 한글을 초·중·종성 자모로 분해한다. 그 밖의 글자는 그대로 둔다."""
    out = []
    for ch in s:
        code = ord(ch) - 0xAC00
        if 0 <= code < 11172:
            out.append(_CHO[code // 588])
            out.append(_JUNG[(code % 588) // 28])
            jong = _JONG[code % 28]
            if jong:
                out.append(jong)
        else:
            out.append(ch)
    return "".join(out)


def jn(s: str) -> str:
    return to_jamo(normalize(s))


# 정지 키워드 변형. (표준형, 변형, 단독 짧은 말로만 인정하는가)
STOP_VARIANTS = [
    ("그만 말해", "그만말해", False),
    ("그만 말해", "그만말해요", False),
    ("그만 말해", "그만해", False),
    ("그만 말해", "그만해요", False),
    ("잠깐만", "잠깐만", False),
    ("잠깐만", "잠깐만요", False),
    ("그만 말해", "그만", True),
    ("잠깐만", "잠깐", True),
]
_STOP_J = [(canon, jn(v), normalize(v), short) for canon, v, short in STOP_VARIANTS]

STOP_THRESHOLD = 88
SHORT_MAX_SEC = 1.2      # "그만"/"잠깐" 단독은 이 길이 이하 발화에서만 인정
STOP_MAX_EXTRA = 2.2     # 발화가 키워드보다 이만큼 배 이상 길면 키워드로 보지 않음(긴 문장 속 우연 일치 억제)


def match_stop(text: str, dur_sec: float | None = None, allow_short: bool = True):
    """정지 키워드면 (표준형, 점수)를, 아니면 None을 돌려준다.
    allow_short=False면 "그만"/"잠깐" 단독형은 보지 않는다(발화 도중 빠른 판정용: "잠깐 생각해 볼게" 오탐 방지)."""
    t = jn(text)
    ts = normalize(text)
    if not t:
        return None
    best = None
    for canon, kj, ks, short in _STOP_J:
        if short:
            if not allow_short:
                continue
            if dur_sec is not None and dur_sec > SHORT_MAX_SEC:
                continue
            # 단독 짧은 말: 전체 비교
            score = fuzz.ratio(t, kj)
        else:
            if len(t) < len(kj) * 0.75 or len(t) > len(kj) * STOP_MAX_EXTRA + 6:
                continue
            # 자모 유사도(오인식 허용) 60% + 음절 유사도(“그 만화” 같은 우연 일치 억제) 40%
            score = 0.6 * fuzz.partial_ratio(kj, t) + 0.4 * fuzz.partial_ratio(ks, ts)
        if score >= STOP_THRESHOLD and (best is None or score > best[1]):
            best = (canon, round(score))
    return best


def name_variants(name: str):
    name = (name or "").strip()
    if not name:
        return []
    return [name, name + "야", name + "아", name + "씨"]


ADDRESS_THRESHOLD = 85


def is_addressed(text: str, names) -> bool:
    t = jn(text)
    for n in names or []:
        nj = jn(n)
        if not nj or len(t) < len(nj):
            continue
        if fuzz.partial_ratio(nj, t) >= ADDRESS_THRESHOLD:
            return True
    return False


ECHO_THRESHOLD = 70
ECHO_MIN_JAMO = 6


def echo_score(text: str, tts_text: str) -> float:
    """인식 결과가 지금 재생 중인 TTS 문장과 얼마나 닮았는지(0~100)."""
    t, r = jn(text), jn(tts_text)
    if not t or not r:
        return 0.0
    if len(t) < ECHO_MIN_JAMO:
        # 아주 짧은 결과는 TTS 안에 그대로 들어 있을 때만 에코로 본다
        return 100.0 if t in r else 0.0
    return float(fuzz.partial_ratio(t, r)) if len(t) <= len(r) else float(fuzz.partial_ratio(r, t))


# Whisper가 무음·잡음에서 자주 지어내는 문장
HALLUCINATIONS = [jn(s) for s in [
    "시청해 주셔서 감사합니다", "구독과 좋아요", "구독 좋아요 알림설정 부탁드립니다",
    "MBC 뉴스", "자막 제공", "자막은 설정에서 선택하실 수 있습니다", "다음 영상에서 만나요",
]]
# 실제로도 말할 수 있는 짧은 말: 신뢰도가 낮을 때만 버린다
WEAK_HALLUCINATIONS = [jn(s) for s in ["감사합니다", "고맙습니다", "시청해주셔서감사합니다"]]


def is_hallucination(text: str, avg_logprob: float = 0.0) -> bool:
    t = jn(text)
    if any(t == h or (len(h) > 8 and h in t) for h in HALLUCINATIONS):
        return True
    return avg_logprob < -0.8 and any(t == h for h in WEAK_HALLUCINATIONS)
