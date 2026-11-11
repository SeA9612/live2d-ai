# Fish Audio 온라인 음성(무료 모델 s2.1-pro-free 전용).
# 과금 방지: 모델 이름을 무료 모델로 고정한다. 유료 모델은 부르지 않는다.
# 결제·한도 오류(401/402/403/429)가 오면 이번 실행 동안 쓰지 않고, 기본 엔진(Heami)으로 넘긴다.
# 말할 문장이 Fish Audio 서버로 보내지고, 모델 개선에 쓰일 수 있다(설정 화면에 안내).
from __future__ import annotations
import json
import time
import urllib.error
import urllib.request

from .base import TTSEngine, TTSResult, VoiceInfo, TTSError, pick_voice
from .. import audio

API_URL = "https://api.fish.audio/v1/tts"
FREE_MODEL = "s2.1-pro-free"
VOICES = [
    VoiceInfo("96ed4e3f47334430b990df471d0a0268", "하윤 Hayoon (Fish 공식)", "ko-KR", "female", "fish_audio"),
]


class FishAudio(TTSEngine):
    id = "fish_audio"
    name = "Fish Audio 하윤(무료, 온라인)"

    def __init__(self):
        self.api_key = ""
        self.blocked = None  # 결제·인증·한도 오류 메시지(설정에서 키를 바꾸면 풀림)

    def configure(self, api_key: str | None):
        key = (api_key or "").strip()
        if key != self.api_key:
            self.api_key = key
            self.blocked = None

    def check(self):
        if not self.api_key:
            return (False, "API 키가 없습니다")
        if self.blocked:
            return (False, self.blocked)
        return (True, None)

    def list_voices(self):
        return list(VOICES)

    def _request(self, text, ref_id, speed):
        body = json.dumps({
            "text": text, "reference_id": ref_id, "format": "wav", "sample_rate": 44100,
            "latency": "normal", "prosody": {"speed": speed, "volume": 0},
        }, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(API_URL, data=body, method="POST", headers={
            "Authorization": f"Bearer {self.api_key}",
            "model": FREE_MODEL,
            "Content-Type": "application/json; charset=utf-8",
        })
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (401, 402, 403, 429):
                self.blocked = f"Fish Audio 사용 불가(HTTP {e.code}) — 기본 음성으로 읽습니다"
            raise TTSError(f"Fish Audio HTTP {e.code}") from None
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise TTSError(f"Fish Audio 연결 실패: {e}") from None

    async def synthesize(self, text, voice_id, rate, volume):
        import asyncio
        ok, err = self.check()
        if not ok:
            raise TTSError(err)
        if not text or not text.strip():
            raise TTSError("빈 문장")
        t0 = time.perf_counter()
        info = pick_voice(VOICES, voice_id)
        speed = float(min(2.0, max(0.5, rate)))
        data = await asyncio.to_thread(self._request, text, info.id, speed)
        pcm, sr = audio.parse_wav(data)
        if volume < 1.0:
            pcm = (pcm.astype("float32") * max(0.0, volume)).astype("int16")
        dur = int(pcm.size * 1000 / sr)
        return TTSResult(wav=audio.make_wav(pcm, sr), sample_rate=sr, duration_ms=dur,
                         envelope=audio.envelope(pcm, sr), words=[], engine=self.id, voice_id=info.id,
                         synth_ms=int((time.perf_counter() - t0) * 1000))
