# TTS 엔진 공통 형식.
from __future__ import annotations
from dataclasses import dataclass, field


class TTSError(Exception):
    pass


@dataclass
class VoiceInfo:
    id: str
    name: str
    lang: str
    gender: str = ""
    engine: str = ""

    def to_dict(self):
        return {"id": self.id, "name": self.name, "lang": self.lang, "gender": self.gender,
                "engine": self.engine}


@dataclass
class TTSResult:
    wav: bytes                 # RIFF WAV(16bit mono)
    sample_rate: int
    duration_ms: int
    envelope: list             # 60fps, 0~1
    words: list = field(default_factory=list)   # [start_ms, end_ms, text]
    engine: str = ""
    voice_id: str = ""
    synth_ms: int = 0
    fallback_from: str | None = None
    errors: list = field(default_factory=list)


class TTSEngine:
    """엔진 인터페이스. rate는 0.5~2.0(1=보통), volume은 0~1."""
    id = ""
    name = ""

    def check(self):
        """(사용 가능 여부, 오류 메시지)"""
        try:
            return (len(self.list_voices()) > 0, None)
        except Exception as e:  # noqa: BLE001
            return (False, str(e))

    def list_voices(self) -> list[VoiceInfo]:
        raise NotImplementedError

    async def synthesize(self, text: str, voice_id: str | None, rate: float, volume: float) -> TTSResult:
        raise NotImplementedError


def pick_voice(voices: list[VoiceInfo], voice_id: str | None) -> VoiceInfo:
    if not voices:
        raise TTSError("사용할 수 있는 음성이 없습니다")
    if voice_id:
        for v in voices:
            if v.id == voice_id:
                return v
    for v in voices:
        if v.lang.lower().startswith("ko"):
            return v
    return voices[0]
