# Silero VAD(ONNX, faster-whisper 패키지 동봉본)로 16kHz 오디오를 발화 단위로 자른다.
# 오디오는 메모리에만 두며 디스크에 쓰지 않는다.
from __future__ import annotations
import os
import numpy as np

from .nearfield import NoiseFloor, rms_dbfs, power_mean_db

SR = 16000
CHUNK = 512          # 32ms
CTX = 64


def default_model_path() -> str:
    import faster_whisper
    return os.path.join(os.path.dirname(faster_whisper.__file__), "assets", "silero_vad_v6.onnx")


class SileroStream:
    """512샘플 단위로 음성 확률을 계산한다(상태 유지)."""

    def __init__(self, path: str | None = None):
        import onnxruntime as ort
        opts = ort.SessionOptions()
        opts.inter_op_num_threads = 1
        opts.intra_op_num_threads = 1
        opts.log_severity_level = 4
        self.sess = ort.InferenceSession(path or default_model_path(),
                                         providers=["CPUExecutionProvider"], sess_options=opts)
        self.reset()

    def reset(self):
        self.h = np.zeros((1, 1, 128), dtype=np.float32)
        self.c = np.zeros((1, 1, 128), dtype=np.float32)
        self.ctx = np.zeros(CTX, dtype=np.float32)

    def prob(self, chunk: np.ndarray) -> float:
        x = np.concatenate([self.ctx, chunk.astype(np.float32)])[None, :]
        out, self.h, self.c = self.sess.run(None, {"input": x, "h": self.h, "c": self.c})
        self.ctx = chunk[-CTX:].astype(np.float32)
        return float(out.reshape(-1)[0])


class Segmenter:
    """VAD 확률에 히스테리시스를 적용해 발화 구간을 만든다.

    feed()는 이벤트 목록을 돌려준다:
      ("start", seg)            발화 시작
      ("progress", seg)         발화 진행 중(청크마다)
      ("end", seg, audio)       발화 종료(앞 패딩 포함 float32 오디오)
    end/drop의 seg["level"] = {speech_dbfs, noise_dbfs, speech_frames}: 근거리 판정용 숫자(오디오 아님).
    """

    def __init__(self, vad: SileroStream, start_th=0.5, end_th=0.35, pre_pad_ms=300,
                 end_silence_ms=600, min_speech_ms=300, max_speech_ms=15000):
        self.vad = vad
        self.start_th, self.end_th = start_th, end_th
        self.pre_pad = int(SR * pre_pad_ms / 1000)
        self.end_silence_ms = end_silence_ms
        self.min_speech = int(SR * min_speech_ms / 1000)
        self.max_speech = int(SR * max_speech_ms / 1000)
        self.seg_seq = 0
        self.noise = NoiseFloor()
        self.reset()

    def reset(self):
        """버퍼와 상태를 모두 비운다(마이크 끔·epoch 변경 시)."""
        self.vad.reset()
        self.pending = np.zeros(0, dtype=np.float32)   # CHUNK 미만 잔여
        self.history = np.zeros(0, dtype=np.float32)   # 발화 전 패딩용 최근 오디오
        self.parts = []                                # 발화 중 오디오 조각 목록
        self.in_speech = False
        self.silence = 0
        self.speech_samples = 0
        self.cur = None
        self.samples_total = 0
        self.speech_db = []                            # 발화 중 음성 프레임(확률 ≥ 시작 문턱)의 dBFS
        self.noise_at_start = None

    def wipe(self):
        for p in self.parts:
            p.fill(0)
        self.history.fill(0)
        self.pending.fill(0)
        self.noise.reset()
        self.reset()

    def current_audio(self) -> np.ndarray:
        return np.concatenate(self.parts) if self.parts else np.zeros(0, dtype=np.float32)

    def feed(self, pcm: np.ndarray, end_silence_ms: int | None = None):
        events = []
        end_sil = int(SR * (end_silence_ms or self.end_silence_ms) / 1000)
        data = np.concatenate([self.pending, pcm]) if self.pending.size else pcm
        n = (data.size // CHUNK) * CHUNK
        self.pending = data[n:].copy()
        for i in range(0, n, CHUNK):
            chunk = data[i:i + CHUNK]
            p = self.vad.prob(chunk)
            db = rms_dbfs(chunk)
            self.samples_total += CHUNK
            if not self.in_speech:
                self.history = np.concatenate([self.history, chunk])[-self.pre_pad:]
                if p < self.end_th:
                    self.noise.update(db)
                if p >= self.start_th:
                    self.speech_db = [db]
                    self.noise_at_start = self.noise.db
                    self.in_speech = True
                    self.seg_seq += 1
                    self.parts = [self.history.copy()]
                    self.silence = 0
                    self.speech_samples = 0
                    self.cur = {"seg_id": f"s-{self.seg_seq}",
                                "start_sample": self.samples_total - self.history.size}
                    events.append(("start", dict(self.cur)))
            else:
                self.parts.append(chunk.copy())
                self.speech_samples += CHUNK
                if p >= self.start_th:
                    self.speech_db.append(db)
                if p < self.end_th:
                    self.silence += CHUNK
                else:
                    self.silence = 0
                total = sum(x.size for x in self.parts)
                if self.silence >= end_sil or total >= self.max_speech:
                    audio = np.concatenate(self.parts)
                    # 끝 무음 일부만 남긴다
                    trim = max(0, self.silence - int(SR * 0.2))
                    if trim:
                        audio = audio[:-trim] if trim < audio.size else audio
                    seg = dict(self.cur)
                    seg["dur_ms"] = int(audio.size * 1000 / SR)
                    seg["speech_ms"] = int((self.speech_samples - self.silence) * 1000 / SR)
                    seg["forced"] = total >= self.max_speech
                    seg["level"] = {"speech_dbfs": power_mean_db(self.speech_db),
                                    "noise_dbfs": self.noise_at_start,
                                    "speech_frames": len(self.speech_db)}
                    self.speech_db = []
                    self.in_speech = False
                    self.parts = []
                    self.history = np.zeros(0, dtype=np.float32)
                    self.cur = None
                    if seg["speech_ms"] * SR / 1000 >= self.min_speech:
                        events.append(("end", seg, audio))
                    else:
                        events.append(("drop", seg))
                else:
                    seg = dict(self.cur)
                    seg["dur_ms"] = int(total * 1000 / SR)
                    events.append(("progress", seg))
        return events
