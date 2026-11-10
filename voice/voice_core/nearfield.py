# 근거리 음성 판정(B-05). 마이크 가까이에서 또렷하게 말한 발화인지 점수(0~1)로 매긴다.
# 근거: (1) 발화 음량(음성 프레임 RMS, dBFS) — 사용자 평소 음량(최근 인정된 발화들의 중앙값)과 비교,
#       (2) 신호 대 잡음비(발화 음량 − 발화 직전까지의 잡음 바닥).
# 오디오는 저장하지 않는다. 숫자(dBFS)만 다루며, 보정값도 숫자 목록으로만 브리지가 설정에 저장한다.
# 답할지 말지는 정하지 않는다(대화 계층이 addressed || engaged || nearField || command 로 판단).
from __future__ import annotations
import math

import numpy as np

FLOOR_DB = -96.0               # 디지털 무음 하한
DEFAULT_REF_DBFS = -28.0       # 보정 전 사용자 평소 음량 가정(브라우저 AGC 켜진 헤드셋·노트북 마이크 기준)
MIN_CALIB = 5                  # 이만큼 모이면 보정값(중앙값)을 쓴다
MAX_CALIB = 30                 # 보정 목록 최대 길이(오래된 것부터 버림)
LEVEL_SPAN_DB = 12.0           # 평소 음량보다 이만큼 작으면 음량 점수 0
SNR_LO_DB, SNR_HI_DB = 6.0, 20.0
W_LEVEL, W_SNR = 0.6, 0.4
DEFAULT_SENSITIVITY = 0.5


def rms_dbfs(x: np.ndarray) -> float:
    """float32(-1~1) 오디오의 RMS를 dBFS로."""
    if x is None or x.size == 0:
        return FLOOR_DB
    p = float(np.mean(np.square(x.astype(np.float64))))
    return max(FLOOR_DB, 10.0 * math.log10(p)) if p > 0 else FLOOR_DB


def power_mean_db(dbs) -> float:
    """dB 값들의 전력 평균(큰 프레임 쪽으로 기움)."""
    dbs = [d for d in dbs if d is not None]
    if not dbs:
        return FLOOR_DB
    p = sum(10 ** (d / 10.0) for d in dbs) / len(dbs)
    return max(FLOOR_DB, 10.0 * math.log10(p)) if p > 0 else FLOOR_DB


class NoiseFloor:
    """음성이 아닌 프레임으로 잡음 바닥(dBFS)을 추적한다. 내려갈 때는 빠르게, 올라갈 때는 천천히."""

    def __init__(self, down=0.2, up=0.02):
        self.down, self.up = down, up
        self.db = None

    def update(self, frame_db: float):
        if self.db is None:
            self.db = frame_db
        else:
            a = self.down if frame_db < self.db else self.up
            self.db += a * (frame_db - self.db)
        return self.db

    def reset(self):
        self.db = None


def median(xs):
    xs = sorted(float(x) for x in xs)
    n = len(xs)
    if n == 0:
        return None
    return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2.0


def clean_history(xs, limit=MAX_CALIB):
    """설정에서 온 보정 목록을 숫자만 남기고 범위·길이를 제한한다."""
    out = []
    for x in xs or []:
        if isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) and -90 <= x <= 0:
            out.append(float(x))
    return out[-limit:]


def reference_dbfs(history) -> tuple[float, bool]:
    """(기준 음량, 보정됨 여부). 보정 표본이 MIN_CALIB 미만이면 기본값."""
    h = clean_history(history)
    if len(h) >= MIN_CALIB:
        return median(h), True
    return DEFAULT_REF_DBFS, False


def threshold(sensitivity: float) -> float:
    """민감도 0~1 → 판정 문턱. 민감도가 높을수록 문턱이 낮아 더 쉽게 근거리로 본다(0.5 → 0.5)."""
    s = min(1.0, max(0.0, float(sensitivity)))
    return 0.8 - 0.6 * s


def score(speech_dbfs: float, noise_dbfs: float | None, ref_dbfs: float) -> dict:
    """근거리 점수 계산(순수 함수)."""
    level = (speech_dbfs - (ref_dbfs - LEVEL_SPAN_DB)) / LEVEL_SPAN_DB
    level = min(1.0, max(0.0, level))
    if noise_dbfs is None:
        snr_db = None
        snr_s = 0.5                    # 잡음 바닥을 아직 모름 → 중립
    else:
        snr_db = speech_dbfs - noise_dbfs
        snr_s = min(1.0, max(0.0, (snr_db - SNR_LO_DB) / (SNR_HI_DB - SNR_LO_DB)))
    return {"score": round(W_LEVEL * level + W_SNR * snr_s, 3), "level_score": round(level, 3),
            "snr_score": round(snr_s, 3), "snr_db": None if snr_db is None else round(snr_db, 1)}


class NearField:
    """보정 상태(브리지가 config로 준 숫자 목록·민감도)를 들고 발화별 판정을 만든다."""

    def __init__(self):
        self.history: list[float] = []
        self.sensitivity = DEFAULT_SENSITIVITY

    def configure(self, cfg: dict | None):
        cfg = cfg or {}
        if "history" in cfg:
            self.history = clean_history(cfg.get("history"))
        if "sensitivity" in cfg and isinstance(cfg["sensitivity"], (int, float)):
            self.sensitivity = min(1.0, max(0.0, float(cfg["sensitivity"])))
        return {"history_len": len(self.history), "sensitivity": self.sensitivity}

    def judge(self, level: dict | None) -> dict:
        """level = {speech_dbfs, noise_dbfs, speech_frames} → {near, score, …}."""
        if not level or level.get("speech_frames", 0) <= 0:
            return {"near": False, "score": 0.0, "basis": "none"}
        ref, calibrated = reference_dbfs(self.history)
        s = score(level["speech_dbfs"], level.get("noise_dbfs"), ref)
        th = threshold(self.sensitivity)
        return {"near": s["score"] >= th, "score": s["score"], "threshold": round(th, 3),
                "speech_dbfs": round(level["speech_dbfs"], 1),
                "noise_dbfs": None if level.get("noise_dbfs") is None else round(level["noise_dbfs"], 1),
                "snr_db": s["snr_db"], "ref_dbfs": round(ref, 1), "calibrated": calibrated,
                "level_score": s["level_score"], "snr_score": s["snr_score"], "basis": "level+snr"}
