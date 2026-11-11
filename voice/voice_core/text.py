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


# Whisper가 이름을 잘못 적는 흔한 방식(자모 한 개 바뀜). 예: 히요리 → 희요리·이요리·히오리·희유리
# 같은 규칙의 JS 구현: app/main/voice/names.js (명령 해석기의 이름 떼기에 사용)
_VOWEL_CONF = {"ㅣ": "ㅢ", "ㅢ": "ㅣ", "ㅛ": "ㅗㅠ", "ㅗ": "ㅛ", "ㅠ": "ㅛㅜ", "ㅜ": "ㅠ",
               "ㅔ": "ㅐ", "ㅐ": "ㅔ", "ㅖ": "ㅔ", "ㅒ": "ㅐ"}
_CHO_CONF = {"ㅎ": "ㅇ", "ㄱ": "ㅋ", "ㅋ": "ㄱ", "ㄷ": "ㅌ", "ㅌ": "ㄷ", "ㅂ": "ㅍ", "ㅍ": "ㅂ",
             "ㅈ": "ㅊ", "ㅊ": "ㅈ"}
NAME_SUFFIXES = ["", "야", "아", "씨", "의", "이"]
MAX_NAME_EDITS = 2


def _syl_alts(ch, vowels_only=False):
    """음절 하나의 (자모 1개 바꾼) 대체 음절 목록."""
    code = ord(ch) - 0xAC00
    if not 0 <= code < 11172:
        return []
    cho, jung, jong = code // 588, (code % 588) // 28, code % 28
    out = []
    for v in _VOWEL_CONF.get(_JUNG[jung], ""):
        out.append(chr(0xAC00 + cho * 588 + _JUNG.index(v) * 28 + jong))
    for c in ("" if vowels_only else _CHO_CONF.get(_CHO[cho], "")):
        out.append(chr(0xAC00 + _CHO.index(c) * 588 + jung * 28 + jong))
    return out


def _drop_h(ch):
    code = ord(ch) - 0xAC00
    if 0 <= code < 11172 and code // 588 == _CHO.index("ㅎ"):
        return chr(0xAC00 + _CHO.index("ㅇ") * 588 + code % 588)
    return ch


def name_forms(name: str):
    """이름과 오인식 변형. 자모 1개(모음·첫 자음), 모음 2개, 또는 첫 ㅎ 탈락 + 모음 1개. 조사 없이 이름만.
    (그 밖의 자음+모음 동시 변형은 다른 낱말과 겹치기 쉬워 제외)"""
    name = normalize(name)
    if not name:
        return []
    def edits(word, vowels_only):
        return {word[:i] + alt + word[i + 1:] for i, ch in enumerate(word)
                for alt in _syl_alts(ch, vowels_only)}

    one = edits(name, False)                 # 자모 1개(모음 또는 첫 자음)
    vow1 = edits(name, True)                 # 모음 1개
    two = set()
    if MAX_NAME_EDITS >= 2:
        for w in vow1:
            two |= edits(w, True)            # 모음 2개
        if name[0] != _drop_h(name[0]):      # 첫 ㅎ 탈락 + 모음 1개 (히요리 → 이유리·이오리: Whisper가 자주 적음)
            dropped = _drop_h(name[0]) + name[1:]
            two |= edits(dropped, True)
    forms = (one | two) - {name}
    return [name] + sorted(forms)


def name_variants(name: str):
    """이름 변형 × 부르는 말(야/아/씨/의/이). 명령 해석기 이름 떼기용 목록."""
    return [f + s for f in name_forms(name) for s in NAME_SUFFIXES]


ADDRESS_THRESHOLD = 90


def is_addressed(text: str, names) -> bool:
    """names: 캐릭터 이름(여러 개 가능). 변형은 여기서 만든다."""
    t = jn(text)
    for n in names or []:
        for form in name_forms(n):
            nj = jn(form)
            if not nj or len(t) < len(nj):
                continue
            if fuzz.partial_ratio(nj, t) >= ADDRESS_THRESHOLD:
                return True
    return False


# STT hotwords(정지 키워드)만으로 이루어진 말. 잡음에서 Whisper가 지어내는 경우가 있다.
HOTWORD_TOKENS = {"그만", "말해", "잠깐만", "그만말해", "잠깐"}
HOTWORD_HALLUCINATION_LOGPROB = -1.4


def is_hotword_only(text: str) -> bool:
    toks = [normalize(x) for x in re.split(r"\s+", text or "") if normalize(x)]
    return bool(toks) and all(t in HOTWORD_TOKENS for t in toks)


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
