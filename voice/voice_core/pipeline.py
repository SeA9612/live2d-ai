# 마이크 오디오 → VAD → STT → 판정(정지 키워드·에코·이름 호출) 파이프라인.
# 오디오는 메모리에만 있고, 마이크를 끄거나 epoch가 바뀌면 즉시 지운다.
from __future__ import annotations
import asyncio
import logging
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from . import text as T
from .vad import SileroStream, Segmenter, SR
from .nearfield import NearField

log = logging.getLogger("pipeline")

KEYWORD_CHECKPOINTS_MS = (700, 1000, 1600)   # TTS 재생 중 빠른 키워드 판정 시점(발화 시작 기준)
KEYWORD_MAX_MS = 2500                         # 이보다 긴 발화는 빠른 판정 대상 아님
PARTIAL_EVERY_MS = 1000
ECHO_TAIL_MS = 800                            # 재생이 끝난 직후에도 잔향을 에코로 의심하는 시간


class TtsState:
    """렌더러가 알려 준 현재 재생 정보."""

    def __init__(self):
        self.utt_id = None
        self.text = ""
        self.words = []
        self.pos_ms = 0
        self.at = 0.0
        self.playing = False
        self.ended_at = 0.0
        self.last_text = ""
        self.last_words = []

    def start(self, utt_id, text, words, pos_ms=0):
        self.utt_id, self.text, self.words = utt_id, text or "", words or []
        self.pos_ms, self.at, self.playing = pos_ms or 0, time.monotonic(), True

    def progress(self, utt_id, pos_ms):
        if self.playing and (utt_id is None or utt_id == self.utt_id):
            self.pos_ms, self.at = pos_ms, time.monotonic()

    def end(self, utt_id=None):
        if self.playing and (utt_id is None or utt_id == self.utt_id):
            self.playing = False
            self.ended_at = time.monotonic()
            self.last_text, self.last_words = self.text, self.words

    def active(self, tail_ms=0):
        if self.playing:
            return True
        return tail_ms > 0 and (time.monotonic() - self.ended_at) * 1000 < tail_ms

    def pos_at(self, mono):
        return self.pos_ms + (mono - self.at) * 1000

    def window_text(self, t_from, t_to):
        """재생 위치 기준 [t_from-3초, t_to+1초] 구간 TTS 글자. 단어 경계가 없으면 전체."""
        text = self.text if self.playing else self.last_text
        words = self.words if self.playing else self.last_words
        if not words or not self.playing:
            return text
        a, b = self.pos_at(t_from) - 3000, self.pos_at(t_to) + 1000
        sel = [w[2] for w in words if w[1] >= a and w[0] <= b]
        return " ".join(sel) if sel else text


class Pipeline:
    def __init__(self, stt, emit, loop: asyncio.AbstractEventLoop):
        self.stt = stt                 # None이면 STT 미준비
        self.emit = emit               # dict → 브리지로 전송
        self.loop = loop
        self.vad = SileroStream()
        self.seg = Segmenter(self.vad)
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="stt")
        self.epoch = 0
        self.mic_on = False
        self.names = []
        self.partials = True
        self.tts = TtsState()
        self.near = NearField()        # 근거리 판정(보정값은 브리지가 config로 준다)
        self.cur = None                # 현재 발화 정보
        self.busy = 0                  # 대기 중인 디코딩 수
        self.futures = set()
        self.dropped_frames = 0

    # ---- 제어 ----
    def set_mic(self, on: bool, epoch: int):
        """마이크 상태 변경. epoch가 바뀌면 버퍼·진행 중 결과를 모두 버린다."""
        if epoch != self.epoch or not on:
            self._wipe()
        self.mic_on, self.epoch = bool(on), int(epoch)
        return {"on": self.mic_on, "epoch": self.epoch}

    def _wipe(self):
        self.seg.wipe()
        self.cur = None
        for f in list(self.futures):
            f.cancel()
        self.futures.clear()

    def set_names(self, names):
        self.names = [n for n in (names or []) if n]
        if self.stt:
            self.stt.set_names(self.names)

    def on_playback(self, msg):
        ev = msg.get("event")
        if ev == "start":
            self.tts.start(msg.get("utt_id"), msg.get("text"), msg.get("words"), msg.get("pos_ms", 0))
        elif ev == "progress":
            self.tts.progress(msg.get("utt_id"), msg.get("pos_ms", 0))
        elif ev == "end":
            self.tts.end(msg.get("utt_id"))

    # ---- 오디오 ----
    def feed(self, epoch: int, pcm16: bytes):
        if not self.mic_on or epoch != self.epoch:
            self.dropped_frames += 1
            return
        x = np.frombuffer(pcm16[: len(pcm16) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0
        tts_now = self.tts.active()
        for ev in self.seg.feed(x, end_silence_ms=350 if tts_now else 600):
            kind = ev[0]
            now = time.monotonic()
            if kind == "start":
                seg = ev[1]
                self.cur = {"seg_id": seg["seg_id"], "t0": now - 0.3, "during_tts": self.tts.active(ECHO_TAIL_MS),
                            "checks": list(KEYWORD_CHECKPOINTS_MS), "next_partial": PARTIAL_EVERY_MS,
                            "keyword_sent": None}
                self.emit({"type": "vad", "event": "speech_start", "epoch": self.epoch,
                           "seg_id": seg["seg_id"], "during_tts": self.cur["during_tts"]})
            elif kind == "progress" and self.cur:
                seg = ev[1]
                if self.tts.active():
                    self.cur["during_tts"] = True
                dur = seg["dur_ms"]
                if self.cur["during_tts"] and self.cur["checks"] and dur >= self.cur["checks"][0] \
                        and dur <= KEYWORD_MAX_MS and self.busy == 0:
                    while self.cur["checks"] and dur >= self.cur["checks"][0]:
                        self.cur["checks"].pop(0)
                    if not self.cur["keyword_sent"]:
                        self._decode("keyword", dict(self.cur), self.seg.current_audio(), now, dur)
                elif self.partials and not self.cur["during_tts"] and dur >= self.cur["next_partial"] \
                        and self.busy == 0:
                    self.cur["next_partial"] = dur + PARTIAL_EVERY_MS
                    self._decode("partial", dict(self.cur), self.seg.current_audio(), now, dur)
            elif kind == "end":
                seg, audio = ev[1], ev[2]
                info = dict(self.cur or {"seg_id": seg["seg_id"], "t0": now, "during_tts": False})
                info["during_tts"] = info.get("during_tts") or self.tts.active(ECHO_TAIL_MS)
                info["level"] = seg.get("level")
                self.emit({"type": "vad", "event": "speech_end", "epoch": self.epoch,
                           "seg_id": seg["seg_id"], "dur_ms": seg["dur_ms"]})
                self._decode("final", info, audio, now, seg["speech_ms"])
                self.cur = None
            elif kind == "drop":
                self.emit({"type": "vad", "event": "speech_end", "epoch": self.epoch,
                           "seg_id": ev[1]["seg_id"], "dur_ms": ev[1]["dur_ms"], "dropped": "too_short"})
                self.cur = None

    # ---- 디코딩 ----
    def _decode(self, kind, info, audio, t_end, speech_ms):
        if self.stt is None or self.stt.model is None:
            if kind == "final":
                self.emit({"type": "error", "code": "STT_NOT_READY", "message": "음성 인식 준비 중",
                           "recoverable": True})
            return
        epoch = self.epoch
        self.busy += 1
        fast = kind != "final"
        fut = self.pool.submit(self.stt.transcribe, audio, fast)
        self.futures.add(fut)

        def done(f):
            self.loop.call_soon_threadsafe(self._on_decoded, f, kind, info, epoch, t_end, speech_ms,
                                           audio.size)
        fut.add_done_callback(done)

    def _on_decoded(self, fut, kind, info, epoch, t_end, speech_ms, n_samples):
        self.busy = max(0, self.busy - 1)
        self.futures.discard(fut)
        if fut.cancelled():
            return
        if epoch != self.epoch or not self.mic_on:
            log.info("이전 epoch 결과 폐기(%s)", kind)
            return
        try:
            r = fut.result()
        except Exception as e:  # noqa: BLE001
            self.emit({"type": "error", "code": "STT_FAILED", "message": str(e), "recoverable": True})
            return
        msg = self.judge(r, kind, info, epoch, t_end, speech_ms, n_samples)
        if kind == "keyword":
            if not msg["flags"]["is_stop_keyword"] or msg["flags"]["echo_suspected"]:
                return
            if self.cur and self.cur["seg_id"] == info["seg_id"]:
                self.cur["keyword_sent"] = msg["flags"]["stop_keyword"]
        if kind == "partial" and (msg["filtered"] or not msg["text"]):
            return
        self.emit(msg)

    def judge(self, r, kind, info, epoch, t_end, speech_ms, n_samples):
        """디코딩 결과에 플래그를 붙인다(순수 판정, 테스트에서 직접 호출 가능)."""
        txt = r["text"]
        dur_s = speech_ms / 1000.0
        stop = T.match_stop(txt, dur_s, allow_short=(kind == "final"))
        low_conf = r["avg_logprob"] < T.HOTWORD_HALLUCINATION_LOGPROB or (r["no_speech_prob"] > 0.6 and r["avg_logprob"] < -1.0)
        if stop and low_conf:
            stop = None          # 신뢰도 낮은 결과로는 정지하지 않는다(잡음 환청 "말해 잠깐만" 등)
        during = bool(info.get("during_tts"))
        filtered = None
        if not T.normalize(txt):
            filtered = "empty"
        elif low_conf and T.is_hotword_only(txt):
            filtered = "hotword_hallucination"
        elif r["no_speech_prob"] > 0.6 and r["avg_logprob"] < -1.0:
            filtered = "no_speech"
        elif T.is_hallucination(txt, r["avg_logprob"]):
            filtered = "hallucination"
        elif len(T.normalize(txt)) < 2 and not stop:
            filtered = "too_short"
        echo_sc, echo = 0.0, False
        if during:
            win = self.tts.window_text(info.get("t0", t_end), t_end)
            if stop:
                # TTS 문장 자체에 키워드가 들어 있으면 자기 목소리로 본다
                kj = T.jn(stop[0])
                wj = T.jn(win)
                echo_sc = float(T.fuzz.partial_ratio(kj, wj)) if wj else 0.0
                echo = echo_sc >= 88
            else:
                echo_sc = T.echo_score(txt, win)
                echo = echo_sc >= T.ECHO_THRESHOLD
        return {
            "type": "transcript", "kind": kind, "epoch": epoch, "seg_id": info.get("seg_id"),
            "text": txt, "avg_logprob": r["avg_logprob"], "no_speech_prob": r["no_speech_prob"],
            "decode_ms": r["ms"], "latency_ms": int((time.monotonic() - t_end) * 1000),
            "dur_ms": int(n_samples * 1000 / SR), "filtered": filtered,
            "flags": {
                "during_tts": during,
                "is_stop_keyword": bool(stop) and filtered in (None, "too_short"),
                "stop_keyword": stop[0] if stop else None,
                "stop_score": stop[1] if stop else 0,
                "echo_suspected": echo, "echo_score": round(echo_sc, 1),
                "addressed": T.is_addressed(txt, self.names),
            },
            "near_field": self.near.judge(info.get("level")) if kind == "final" else None,
        }
