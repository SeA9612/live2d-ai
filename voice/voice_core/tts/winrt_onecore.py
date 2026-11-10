# Windows OneCore 음성(Windows.Media.SpeechSynthesis). 기본 엔진, 한국어 Microsoft Heami.
from __future__ import annotations
import time

from .base import TTSEngine, TTSResult, VoiceInfo, TTSError, pick_voice
from .. import audio


class WinRTOneCore(TTSEngine):
    id = "winrt_onecore"
    name = "Windows 음성(OneCore, 기본)"

    def _voices_raw(self):
        from winrt.windows.media.speechsynthesis import SpeechSynthesizer
        return list(SpeechSynthesizer.all_voices)

    def list_voices(self):
        out = []
        for v in self._voices_raw():
            g = {0: "male", 1: "female"}.get(int(v.gender), "")
            out.append(VoiceInfo(v.id, v.display_name, v.language, g, self.id))
        return out

    async def synthesize(self, text, voice_id, rate, volume):
        from winrt.windows.media.speechsynthesis import SpeechSynthesizer
        from winrt.windows.storage.streams import DataReader
        if not text or not text.strip():
            raise TTSError("빈 문장")
        t0 = time.perf_counter()
        raw = self._voices_raw()
        info = pick_voice(self.list_voices(), voice_id)
        voice = next(v for v in raw if v.id == info.id)
        s = SpeechSynthesizer()
        s.voice = voice
        s.options.speaking_rate = float(min(6.0, max(0.5, rate)))
        s.options.audio_volume = float(min(1.0, max(0.0, volume)))
        s.options.include_word_boundary_metadata = True
        st = await s.synthesize_text_to_stream_async(text)
        r = DataReader(st.get_input_stream_at(0))
        await r.load_async(st.size)
        buf = bytearray(st.size)
        r.read_bytes(buf)
        pcm, sr = audio.parse_wav(bytes(buf))
        dur = int(pcm.size * 1000 / sr)
        return TTSResult(wav=audio.make_wav(pcm, sr), sample_rate=sr, duration_ms=dur,
                         envelope=audio.envelope(pcm, sr), words=self._words(st, dur),
                         engine=self.id, voice_id=info.id,
                         synth_ms=int((time.perf_counter() - t0) * 1000))

    @staticmethod
    def _words(st, dur_ms):
        """단어 경계 [시작ms, 끝ms, 글자]. 실패하면 빈 목록."""
        try:
            from winrt.windows.media.core import SpeechCue
            items = []
            for tr in st.timed_metadata_tracks:
                if tr.id != "SpeechWord":
                    continue
                for c in tr.cues:
                    sc = c.as_(SpeechCue)
                    items.append([int(sc.start_time.total_seconds() * 1000), sc.text])
            items.sort(key=lambda x: x[0])
            out = []
            for i, (st_ms, txt) in enumerate(items):
                end = items[i + 1][0] if i + 1 < len(items) else dur_ms
                out.append([st_ms, end, txt])
            return out
        except Exception:  # noqa: BLE001
            return []
