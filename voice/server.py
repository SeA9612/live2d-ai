# 음성 보조 프로세스(사이드카). 127.0.0.1 임의 포트에서 WebSocket을 열고,
# 시작하면 stdout에 {"type":"listening","port":..,"token":..} 한 줄을 출력한다.
# 오디오는 디스크에 쓰지 않는다. stdin이 닫히면(부모 종료) 스스로 끝난다.
from __future__ import annotations
import argparse
import asyncio
import base64
import hmac
import json
import logging
import os
import secrets
import struct
import sys
import threading
import time

sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from websockets.asyncio.server import serve  # noqa: E402
from websockets.exceptions import ConnectionClosed  # noqa: E402

from voice_core import tts  # noqa: E402
from voice_core.pipeline import Pipeline  # noqa: E402
from voice_core.stt import STT, default_model_dir  # noqa: E402

PROTO = 1
AUDIO_MAGIC = b"AUD0"
AUDIO_HDR = struct.Struct("<4sIQ")   # magic, epoch(u32), seq(u64)

log = logging.getLogger("server")


class Server:
    def __init__(self, args):
        self.args = args
        self.token = secrets.token_urlsafe(24)
        self.clients = {}          # ws → role
        self.status = {"stt": "loading" if not args.no_stt else "off", "tts": "loading",
                       "stt_device": None, "stt_error": None}
        self.stt = None
        self.pipe = None
        self.loop = None
        self.stop_event = None

    # ---- 송신 ----
    def emit(self, msg, roles=("bridge",)):
        data = json.dumps(msg, ensure_ascii=False)
        for ws, role in list(self.clients.items()):
            if role in roles or msg.get("type") in ("status",):
                asyncio.ensure_future(self._send(ws, data))

    @staticmethod
    async def _send(ws, data):
        try:
            await ws.send(data)
        except ConnectionClosed:
            pass

    def set_status(self, **kw):
        self.status.update(kw)
        self.emit({"type": "status", **self.status}, roles=("bridge", "audio"))

    # ---- 시작 ----
    async def run(self):
        self.loop = asyncio.get_running_loop()
        self.stop_event = asyncio.Event()
        self.pipe = Pipeline(None, lambda m: self.emit(m, roles=("bridge",) if m["type"] != "vad"
                                                       else ("bridge", "audio")), self.loop)
        async with serve(self.handler, "127.0.0.1", self.args.port, max_size=16 * 1024 * 1024,
                         ping_interval=20, ping_timeout=20) as srv:
            port = srv.sockets[0].getsockname()[1] if hasattr(srv, "sockets") else \
                list(srv.server.sockets)[0].getsockname()[1]
            print(json.dumps({"type": "listening", "port": port, "token": self.token,
                              "pid": os.getpid(), "proto": PROTO}), flush=True)
            threading.Thread(target=self._watch_stdin, daemon=True).start()
            asyncio.ensure_future(self._init_tts())
            if not self.args.no_stt:
                threading.Thread(target=self._load_stt, daemon=True).start()
            await self.stop_event.wait()
        log.info("종료")

    def _watch_stdin(self):
        if self.args.no_stdin_watch:
            return
        try:
            while sys.stdin.buffer.read(1024):
                pass
        except Exception:  # noqa: BLE001
            pass
        log.info("부모 프로세스 연결 끊김 → 종료")
        self.loop.call_soon_threadsafe(self.stop_event.set)

    async def _init_tts(self):
        try:
            tts.load_builtin()
            engines = await asyncio.to_thread(tts.list_engines)
            ok = any(e["available"] for e in engines)
            self.set_status(tts="ready" if ok else "error", tts_engines=engines)
        except Exception as e:  # noqa: BLE001
            log.exception("TTS 초기화 실패")
            self.set_status(tts="error", tts_error=str(e))

    def _load_stt(self):
        try:
            stt = STT(self.args.model_dir, self.args.device, self.args.compute)
            state = stt.load()
            stt.set_names(self.pipe.names)
            self.stt = stt
            self.pipe.stt = stt
            self.loop.call_soon_threadsafe(lambda: self.set_status(
                stt=state, stt_device=f"{stt.device}/{stt.compute_type}", stt_load_ms=stt.load_ms))
        except Exception as e:  # noqa: BLE001
            log.exception("STT 로드 실패")
            self.loop.call_soon_threadsafe(lambda: self.set_status(stt="error", stt_error=str(e)))

    # ---- 연결 ----
    async def handler(self, ws):
        try:
            first = await asyncio.wait_for(ws.recv(), timeout=5)
            msg = json.loads(first)
            if msg.get("type") != "hello" or not hmac.compare_digest(str(msg.get("token", "")), self.token):
                await ws.send(json.dumps({"type": "error", "code": "AUTH", "message": "인증 실패"}))
                await ws.close(4001, "auth")
                return
        except Exception:  # noqa: BLE001
            await ws.close(4001, "auth")
            return
        role = msg.get("role") if msg.get("role") in ("bridge", "audio") else "audio"
        self.clients[ws] = role
        await ws.send(json.dumps({"type": "hello_ok", "proto": PROTO, "role": role, **self.status},
                                 ensure_ascii=False))
        try:
            async for raw in ws:
                if isinstance(raw, bytes):
                    self._on_audio(raw)
                else:
                    await self._on_json(ws, role, json.loads(raw))
        except ConnectionClosed:
            pass
        except Exception:  # noqa: BLE001
            log.exception("연결 처리 오류")
        finally:
            self.clients.pop(ws, None)

    def _on_audio(self, raw: bytes):
        if len(raw) < AUDIO_HDR.size:
            return
        magic, epoch, _seq = AUDIO_HDR.unpack_from(raw)
        if magic != AUDIO_MAGIC:
            return
        self.pipe.feed(epoch, raw[AUDIO_HDR.size:])

    async def _on_json(self, ws, role, msg):
        t = msg.get("type")
        if t == "tts_playback":
            self.pipe.on_playback(msg)
        elif t == "rpc":
            asyncio.ensure_future(self._rpc(ws, msg))
        elif t == "ping":
            await ws.send(json.dumps({"type": "pong", "ts": msg.get("ts")}))

    async def _rpc(self, ws, msg):
        rid, method, p = msg.get("req_id"), msg.get("method"), msg.get("params") or {}
        try:
            result = await self._call(method, p)
            out = {"type": "rpc_result", "req_id": rid, "ok": True, "result": result}
        except Exception as e:  # noqa: BLE001
            log.warning("rpc %s 실패: %s", method, e)
            out = {"type": "rpc_result", "req_id": rid, "ok": False,
                   "error": {"code": type(e).__name__, "message": str(e)}}
        await self._send(ws, json.dumps(out, ensure_ascii=False))

    async def _call(self, method, p):
        if method == "status":
            return self.status
        if method == "list_engines":
            return await asyncio.to_thread(tts.list_engines)
        if method == "list_voices":
            eng = tts.get(p.get("engine"))
            return {"engine": eng.id, "voices": [v.to_dict() for v in await asyncio.to_thread(eng.list_voices)]}
        if method == "synthesize":
            r = await tts.synthesize(p.get("text", ""), p.get("engine"), p.get("voice_id"),
                                     float(p.get("rate", 1.0)), float(p.get("volume", 1.0)),
                                     fallback=p.get("fallback", True))
            return {"wav_b64": base64.b64encode(r.wav).decode("ascii"), "sample_rate": r.sample_rate,
                    "duration_ms": r.duration_ms, "envelope": r.envelope, "envelope_fps": 60,
                    "words": r.words, "engine": r.engine, "voice_id": r.voice_id, "synth_ms": r.synth_ms,
                    "fallback_from": r.fallback_from, "errors": r.errors}
        if method == "config":
            if "tts" in p:
                tts.configure(p["tts"] or {})
            if "names" in p:
                self.pipe.set_names(p["names"])
            if "partials" in p:
                self.pipe.partials = bool(p["partials"])
            if "near_field" in p:
                self.pipe.near.configure(p["near_field"])
            return {"names": self.pipe.names, "partials": self.pipe.partials,
                    "near_field": {"history_len": len(self.pipe.near.history),
                                   "sensitivity": self.pipe.near.sensitivity}}
        if method == "mic_state":
            return self.pipe.set_mic(bool(p.get("on")), int(p.get("epoch", 0)))
        if method == "shutdown":
            self.loop.call_later(0.1, self.stop_event.set)
            return True
        raise ValueError(f"알 수 없는 요청: {method}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--model-dir", default=os.environ.get("LIVE2DAI_STT_MODEL") or default_model_dir())
    ap.add_argument("--device", default=os.environ.get("LIVE2DAI_STT_DEVICE", "cuda"))
    ap.add_argument("--compute", default=os.environ.get("LIVE2DAI_STT_COMPUTE", "int8_float16"))
    ap.add_argument("--no-stt", action="store_true", help="TTS만 실행(테스트용)")
    ap.add_argument("--no-stdin-watch", action="store_true")
    ap.add_argument("--log", default="INFO")
    args = ap.parse_args()
    logging.basicConfig(stream=sys.stderr, level=args.log,
                        format="%(asctime)s %(name)s %(levelname)s %(message)s")
    logging.getLogger("faster_whisper").setLevel(logging.WARNING)
    t0 = time.time()
    try:
        asyncio.run(Server(args).run())
    except KeyboardInterrupt:
        pass
    log.info("실행 시간 %.1fs", time.time() - t0)
    # stdin 감시 스레드가 막혀 있어도 바로 끝낸다(인터프리터 종료 시 stdin 잠금 충돌 방지)
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0)


if __name__ == "__main__":
    main()
