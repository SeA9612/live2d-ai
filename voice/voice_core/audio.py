# WAV 읽기/쓰기, 리샘플, 립싱크용 엔벨로프 계산.
from __future__ import annotations
import struct
import numpy as np


def parse_wav(data: bytes):
    """RIFF WAV(16bit PCM) → (int16 ndarray mono, sample_rate). fmt 확장 크기도 처리."""
    if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError("WAV 형식이 아닙니다")
    pos, sr, ch, pcm = 12, None, 1, None
    while pos + 8 <= len(data):
        cid, size = data[pos:pos + 4], struct.unpack("<I", data[pos + 4:pos + 8])[0]
        body = data[pos + 8:pos + 8 + size]
        if cid == b"fmt ":
            fmt, ch, sr = struct.unpack("<HHI", body[:8])
            bits = struct.unpack("<H", body[14:16])[0]
            if fmt not in (1, 0xFFFE) or bits != 16:
                raise ValueError(f"지원하지 않는 WAV 형식(fmt={fmt}, bits={bits})")
        elif cid == b"data":
            pcm = np.frombuffer(body[: len(body) // 2 * 2], dtype="<i2")
        pos += 8 + size + (size & 1)
    if sr is None or pcm is None:
        raise ValueError("WAV fmt/data 청크가 없습니다")
    if ch > 1:
        pcm = pcm.reshape(-1, ch).mean(axis=1).astype(np.int16)
    return pcm, sr


def make_wav(pcm: np.ndarray, sr: int) -> bytes:
    raw = np.asarray(pcm, dtype="<i2").tobytes()
    hdr = struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + len(raw), b"WAVE", b"fmt ", 16,
                      1, 1, sr, sr * 2, 2, 16, b"data", len(raw))
    return hdr + raw


def resample(x: np.ndarray, sr_in: int, sr_out: int) -> np.ndarray:
    """간단한 선형 보간 리샘플(float32). 다운샘플 때는 이동평균으로 저역 통과."""
    x = np.asarray(x, dtype=np.float32)
    if sr_in == sr_out or x.size == 0:
        return x
    if sr_out < sr_in:
        k = max(1, int(round(sr_in / sr_out)))
        if k > 1:
            x = np.convolve(x, np.ones(k, dtype=np.float32) / k, mode="same")
    n_out = int(round(x.size * sr_out / sr_in))
    t = np.linspace(0, x.size - 1, n_out, dtype=np.float64)
    return np.interp(t, np.arange(x.size), x).astype(np.float32)


def envelope(pcm: np.ndarray, sr: int, fps: int = 60, attack_ms=30, release_ms=80):
    """RMS 엔벨로프(fps 간격, 0~1). 상위 95퍼센타일 기준 정규화 + 어택/릴리즈 스무딩."""
    x = np.asarray(pcm)
    x = x.astype(np.float32) / 32768.0 if x.dtype.kind == "i" else x.astype(np.float32)
    hop = sr / fps
    n = int(np.ceil(x.size / hop)) if x.size else 0
    if n == 0:
        return []
    win = int(hop)
    rms = np.zeros(n, dtype=np.float32)
    for i in range(n):
        seg = x[int(i * hop):int(i * hop) + win]
        rms[i] = float(np.sqrt(np.mean(seg * seg))) if seg.size else 0.0
    ref = float(np.percentile(rms, 95)) or 1.0
    v = np.clip(rms / ref, 0, 1)
    dt = 1000.0 / fps
    a_c = 1 - np.exp(-dt / attack_ms)
    r_c = 1 - np.exp(-dt / release_ms)
    out, y = [], 0.0
    for val in v:
        y += (val - y) * (a_c if val > y else r_c)
        out.append(round(float(y), 3))
    return out


def rms_dbfs(pcm) -> float:
    x = np.asarray(pcm)
    x = x.astype(np.float32) / 32768.0 if x.dtype.kind == "i" else x.astype(np.float32)
    r = float(np.sqrt(np.mean(x * x))) if x.size else 0.0
    return 20 * np.log10(max(r, 1e-9))
