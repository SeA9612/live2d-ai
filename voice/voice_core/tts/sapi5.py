# SAPI5(Microsoft Heami Desktop) 폴백 엔진. COM은 전용 스레드 하나에서만 호출한다.
from __future__ import annotations
import asyncio
import math
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from .base import TTSEngine, TTSResult, VoiceInfo, TTSError, pick_voice
from .. import audio

SAFT24kHz16BitMono = 26
SR = 24000
_LCID = {0x412: "ko-KR", 0x409: "en-US", 0x411: "ja-JP", 0x804: "zh-CN"}


def _com_init():
    import comtypes
    comtypes.CoInitialize()


class Sapi5(TTSEngine):
    id = "sapi5"
    name = "Windows 음성(SAPI5, 예비)"

    def __init__(self):
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="sapi5", initializer=_com_init)

    @staticmethod
    def _tokens():
        import comtypes.client
        sp = comtypes.client.CreateObject("SAPI.SpVoice")
        toks = sp.GetVoices()
        return sp, [toks.Item(i) for i in range(toks.Count)]

    def _list(self):
        _sp, toks = self._tokens()
        out = []
        for t in toks:
            lang, g = "", ""
            try:
                lcid = int(t.GetAttribute("Language").split(";")[0], 16)
                lang = _LCID.get(lcid, hex(lcid))
            except Exception:  # noqa: BLE001
                pass
            try:
                g = t.GetAttribute("Gender").lower()
            except Exception:  # noqa: BLE001
                pass
            out.append(VoiceInfo(t.Id, t.GetDescription(), lang, g, self.id))
        return out

    def list_voices(self):
        return self._pool.submit(self._list).result(timeout=15)

    def _synth(self, text, voice_id, rate, volume):
        import comtypes.client
        t0 = time.perf_counter()
        sp, toks = self._tokens()
        info = pick_voice(self._list(), voice_id)
        for t in toks:
            if t.Id == info.id:
                sp.Voice = t
        # 앱 속도 0.5~2.0 → SAPI -10~10 (10이면 약 3배 빠름)
        r = max(0.5, min(2.0, float(rate)))
        sp.Rate = int(max(-10, min(10, round(10 * math.log(r) / math.log(3)))))
        sp.Volume = int(max(0, min(100, round(float(volume) * 100))))
        ms = comtypes.client.CreateObject("SAPI.SpMemoryStream")
        fmt = comtypes.client.CreateObject("SAPI.SpAudioFormat")
        fmt.Type = SAFT24kHz16BitMono
        ms.Format = fmt
        sp.AudioOutputStream = ms
        sp.Speak(text, 0)
        data = bytes(ms.GetData())
        pcm = np.frombuffer(data[: len(data) // 2 * 2], dtype="<i2")
        if pcm.size == 0:
            raise TTSError("SAPI5가 소리를 만들지 않았습니다")
        dur = int(pcm.size * 1000 / SR)
        return TTSResult(wav=audio.make_wav(pcm, SR), sample_rate=SR, duration_ms=dur,
                         envelope=audio.envelope(pcm, SR), words=[], engine=self.id,
                         voice_id=info.id, synth_ms=int((time.perf_counter() - t0) * 1000))

    async def synthesize(self, text, voice_id, rate, volume):
        if not text or not text.strip():
            raise TTSError("빈 문장")
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(self._pool, self._synth, text, voice_id, rate, volume)
