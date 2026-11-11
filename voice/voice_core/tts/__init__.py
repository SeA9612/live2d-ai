# TTS 엔진 등록소. 새 엔진은 TTSEngine을 구현하고 register()로 추가한다.
from __future__ import annotations
import logging
from .base import TTSEngine, TTSResult, VoiceInfo, TTSError  # noqa: F401

log = logging.getLogger("tts")

_ENGINES: dict[str, TTSEngine] = {}
# 예전 이름도 받아 준다(설정 기본값 'sapi' 등)
ALIASES = {"winrt": "winrt_onecore", "onecore": "winrt_onecore", "sapi": "sapi5"}
DEFAULT_ORDER = ["winrt_onecore", "sapi5"]


def register(engine: TTSEngine):
    _ENGINES[engine.id] = engine
    if engine.id not in DEFAULT_ORDER:
        DEFAULT_ORDER.append(engine.id)


def resolve(engine_id: str | None) -> str:
    eid = ALIASES.get(engine_id or "", engine_id or "")
    if eid in _ENGINES:
        return eid
    return next((e for e in DEFAULT_ORDER if e in _ENGINES), eid)


def get(engine_id: str | None) -> TTSEngine:
    return _ENGINES[resolve(engine_id)]


def list_engines():
    out = []
    for e in _ENGINES.values():
        ok, err = e.check()
        out.append({"id": e.id, "name": e.name, "available": ok, "error": err,
                    "default": e.id == DEFAULT_ORDER[0]})
    return out


def load_builtin():
    from .winrt_onecore import WinRTOneCore
    from .sapi5 import Sapi5
    register(WinRTOneCore())
    register(Sapi5())
    from .fish_audio import FishAudio
    register(FishAudio())


def configure(opts: dict):
    """엔진별 설정(예: Fish Audio API 키). 키는 메모리에만 둔다."""
    fish = _ENGINES.get("fish_audio")
    if fish is not None and "fish_api_key" in opts:
        fish.configure(opts.get("fish_api_key"))


async def synthesize(text, engine_id=None, voice_id=None, rate=1.0, volume=1.0, fallback=True):
    """요청 엔진으로 합성하고, 실패하면 다른 엔진으로 차례로 다시 시도한다."""
    first = resolve(engine_id)
    order = [first] + ([e for e in DEFAULT_ORDER if e != first and e in _ENGINES] if fallback else [])
    errors = []
    for eid in order:
        try:
            res = await _ENGINES[eid].synthesize(text, voice_id if eid == first else None, rate, volume)
            res.fallback_from = first if eid != first else None
            res.errors = errors
            return res
        except Exception as e:  # noqa: BLE001
            log.warning("TTS 실패(%s): %s", eid, e)
            errors.append({"engine": eid, "message": str(e)})
    raise TTSError("모든 TTS 엔진이 실패했습니다: " +
                   "; ".join(f"{x['engine']}: {x['message']}" for x in errors))
