# faster-whisper 래퍼. 모델 로드는 한 번, 디코딩은 단일 작업 스레드에서 순서대로 한다.
from __future__ import annotations
import os
import time
import logging
import numpy as np

from . import cuda_dll

log = logging.getLogger("stt")


class STT:
    def __init__(self, model_path: str, device: str = "cuda", compute_type: str = "int8_float16"):
        self.model_path = model_path
        self.want_device = device
        self.want_compute = compute_type
        self.model = None
        self.device = None
        self.compute_type = None
        self.load_ms = None
        self.hotwords = "그만 말해 잠깐만"

    def load(self):
        """CUDA로 먼저 시도하고, 실패하면 CPU int8로 내린다. (상태 문자열을 돌려줌)"""
        cuda_dll.register()
        from faster_whisper import WhisperModel
        t0 = time.perf_counter()
        attempts = [(self.want_device, self.want_compute)]
        if self.want_device != "cpu":
            attempts.append(("cpu", "int8"))
        last = None
        for dev, ct in attempts:
            try:
                m = WhisperModel(self.model_path, device=dev, compute_type=ct)
                # 실제 디코딩까지 해 봐야 DLL 문제가 드러난다
                m.transcribe(np.zeros(16000, dtype=np.float32), language="ko", beam_size=1,
                             without_timestamps=True, condition_on_previous_text=False)
                self.model, self.device, self.compute_type = m, dev, ct
                self.load_ms = int((time.perf_counter() - t0) * 1000)
                log.info("STT 준비: %s %s (%d ms)", dev, ct, self.load_ms)
                return "ready" if dev == self.want_device else "degraded_cpu"
            except Exception as e:  # noqa: BLE001
                last = e
                log.warning("STT 로드 실패(%s/%s): %s", dev, ct, e)
        raise RuntimeError(f"STT 모델을 불러오지 못했습니다: {last}")

    def set_names(self, names):
        # 이름은 hotwords에 넣지 않는다: 넣으면 Whisper가 받아쓰기에서 이름을 빼 버린다(재검증 02, 9/22 누락).
        # 이름 오인식(희요리 등)은 text.name_forms 쪽에서 받는다. initial_prompt에 명령 예문도 넣지 않는다(환청).
        self.hotwords = "그만 말해 잠깐만"

    def transcribe(self, audio: np.ndarray, fast: bool = False):
        """float32 16k mono → dict(text, avg_logprob, no_speech_prob, ms)."""
        t0 = time.perf_counter()
        segments, _info = self.model.transcribe(
            audio.astype(np.float32), language="ko", task="transcribe",
            beam_size=1 if fast else 2, vad_filter=False,
            condition_on_previous_text=False, without_timestamps=True,
            temperature=0.0, no_speech_threshold=0.6, log_prob_threshold=-1.0,
            hotwords=self.hotwords,
        )
        segs = list(segments)
        text = "".join(s.text for s in segs).strip()
        if segs:
            avg = float(np.mean([s.avg_logprob for s in segs]))
            nsp = float(max(s.no_speech_prob for s in segs))
        else:
            avg, nsp = -9.0, 1.0
        return {"text": text, "avg_logprob": round(avg, 3), "no_speech_prob": round(nsp, 3),
                "ms": int((time.perf_counter() - t0) * 1000)}


def default_model_dir() -> str:
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(here, "models", "faster-whisper-large-v3-turbo")
