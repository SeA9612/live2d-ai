# 실제 사이드카(실제 GPU STT + 실제 TTS)를 띄워 끝까지 검증한다.
# TTS로 만든 한국어 음성을 마이크 대신 20ms 프레임으로 실시간 속도로 보낸다(스피커 재생 없음).
# 실행: voice\.venv\Scripts\python.exe -X utf8 tests\voice\eval_sidecar.py [--json out.json]
from __future__ import annotations
import argparse
import asyncio
import base64
import json
import os
import struct
import subprocess
import sys
import time

import numpy as np
from rapidfuzz.distance import Levenshtein
from websockets.asyncio.client import connect

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
VOICE = os.path.join(ROOT, "voice")
sys.path.insert(0, VOICE)
from voice_core import audio as A  # noqa: E402
from voice_core.text import normalize  # noqa: E402

PY = os.path.join(VOICE, ".venv", "Scripts", "python.exe")
HDR = struct.Struct("<4sIQ")

SENTENCES = [
    "오늘 날씨가 정말 좋네요.",
    "히요리야 지금 몇 시야?",
    "내일 아침 일곱 시에 알람 맞춰 줘.",
    "점심으로 김치찌개를 먹었어.",
    "이번 주말에 친구들이랑 영화 보러 갈 거야.",
    "요즘 공부가 너무 힘들어서 좀 쉬고 싶어.",
    "히요리 오늘 기분은 어때?",
    "회의 자료를 정리하는 데 시간이 오래 걸렸어.",
    "커피 한 잔 마시면서 음악 들을래.",
    "버스가 늦게 와서 지각할 뻔했어.",
    "새로 산 키보드 소리가 마음에 들어.",
    "저녁에는 산책을 좀 해야겠다.",
]
STOPS = ["그만 말해", "잠깐만", "그만 말해요", "잠깐만요"]
NON_STOPS = ["그런데 말이야", "잠깐 생각해 볼게", "그만큼 좋았어", "오늘 날씨 어때", "음 그렇구나", "말해 봐"]
TTS_PLAYING_TEXT = "오늘은 맑고 따뜻한 하루가 될 거예요. 산책하기 딱 좋은 날씨네요."


class Client:
    def __init__(self, ws):
        self.ws = ws
        self.seq = 0
        self.rid = 0
        self.pending = {}
        self.events = asyncio.Queue()
        self.status = {}

    async def reader(self):
        async for raw in self.ws:
            m = json.loads(raw)
            if m["type"] == "rpc_result":
                fut = self.pending.pop(m["req_id"], None)
                if fut:
                    fut.set_result(m)
            else:
                if m["type"] == "status":
                    self.status = m
                await self.events.put((time.perf_counter(), m))

    async def rpc(self, method, **params):
        self.rid += 1
        rid = f"r{self.rid}"
        fut = asyncio.get_running_loop().create_future()
        self.pending[rid] = fut
        await self.ws.send(json.dumps({"type": "rpc", "req_id": rid, "method": method, "params": params}))
        m = await asyncio.wait_for(fut, 60)
        if not m["ok"]:
            raise RuntimeError(m["error"])
        return m["result"]

    async def send_pcm(self, pcm16: np.ndarray, epoch: int, realtime=True):
        """20ms 프레임을 100ms 묶음으로 실시간 속도에 맞춰 보낸다. 마지막 묶음 송신 시각을 돌려준다."""
        fr = 320
        t0 = time.perf_counter()
        sent = 0
        for i in range(0, pcm16.size, fr):
            self.seq += 1
            chunk = pcm16[i:i + fr]
            await self.ws.send(HDR.pack(b"AUD0", epoch, self.seq) + chunk.astype("<i2").tobytes())
            sent += chunk.size
            if realtime and (i // fr) % 5 == 4:
                target = t0 + sent / 16000
                d = target - time.perf_counter()
                if d > 0:
                    await asyncio.sleep(d)
        return time.perf_counter()

    async def drain(self):
        out = []
        while not self.events.empty():
            out.append(self.events.get_nowait())
        return out

    async def wait_for(self, pred, timeout):
        end = time.perf_counter() + timeout
        got = []
        while True:
            left = end - time.perf_counter()
            if left <= 0:
                return None, got
            try:
                t, m = await asyncio.wait_for(self.events.get(), left)
            except asyncio.TimeoutError:
                return None, got
            got.append((t, m))
            if pred(m):
                return (t, m), got


async def synth16(c: Client, text, rate=1.0, engine="winrt_onecore"):
    r = await c.rpc("synthesize", text=text, engine=engine, rate=rate, volume=1.0)
    pcm, sr = A.parse_wav(base64.b64decode(r["wav_b64"]))
    x = pcm.astype(np.float32) / 32768.0
    x = A.resample(x, sr, 16000)
    # 마지막 유성 구간 끝(-45dBFS 이상) 위치
    env = np.abs(x)
    idx = np.where(env > 10 ** (-45 / 20))[0]
    speech_end = (idx[-1] + 1) if idx.size else x.size
    return (np.clip(x, -1, 1) * 32767).astype(np.int16), speech_end / 16000.0, r


def silence(sec):
    return np.zeros(int(16000 * sec), dtype=np.int16)


def cer(ref, hyp):
    r, h = normalize(ref), normalize(hyp)
    return Levenshtein.distance(r, h) / max(1, len(r))


async def main(args):
    proc = subprocess.Popen([PY, "-X", "utf8", os.path.join(VOICE, "server.py")],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(args.log, "w", encoding="utf-8"),
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    report = {}
    try:
        line = proc.stdout.readline().decode("utf-8")
        info = json.loads(line)
        print("사이드카:", info["port"])
        async with connect(f"ws://127.0.0.1:{info['port']}", max_size=16 * 1024 * 1024) as ws:
            await ws.send(json.dumps({"type": "hello", "token": "wrong", "role": "bridge"}))
            bad = json.loads(await ws.recv())
            report["auth_wrong_token_rejected"] = bad.get("code") == "AUTH"
        ws = await connect(f"ws://127.0.0.1:{info['port']}", max_size=16 * 1024 * 1024)
        await ws.send(json.dumps({"type": "hello", "token": info["token"], "role": "bridge"}))
        hello = json.loads(await ws.recv())
        c = Client(ws)
        asyncio.ensure_future(c.reader())
        t_start = time.perf_counter()
        while c.status.get("stt") not in ("ready", "degraded_cpu", "error"):
            await asyncio.sleep(0.2)
        report["stt_status"] = c.status
        report["stt_ready_s"] = round(time.perf_counter() - t_start, 1)
        print("STT:", c.status.get("stt"), c.status.get("stt_device"), c.status.get("stt_load_ms"))
        await c.rpc("config", names=["히요리"], partials=False)
        epoch = 1
        await c.rpc("mic_state", on=True, epoch=epoch)

        # 1) 일반 문장 정확도·지연
        rows = []
        for i, s in enumerate(SENTENCES):
            rate = [1.0, 1.15, 0.9][i % 3]
            engine = "sapi5" if i % 4 == 3 else "winrt_onecore"
            pcm, speech_end, _ = await synth16(c, s, rate, engine)
            await c.drain()
            await c.send_pcm(silence(0.4), epoch)
            t_send0 = time.perf_counter()
            await c.send_pcm(np.concatenate([pcm, silence(1.5)]), epoch)
            hit, _ = await c.wait_for(lambda m: m["type"] == "transcript" and m["kind"] == "final", 8)
            if not hit:
                rows.append({"ref": s, "hyp": None})
                continue
            t, m = hit
            lat = t - (t_send0 + 0.0 + speech_end)
            rows.append({"ref": s, "hyp": m["text"], "cer": round(cer(s, m["text"]), 3),
                         "end_to_final_ms": int(lat * 1000), "decode_ms": m["decode_ms"],
                         "addressed": m["flags"]["addressed"], "engine": engine, "rate": rate,
                         "filtered": m["filtered"]})
            print(f"  [{engine} x{rate}] {s} → {m['text']}  ({int(lat*1000)}ms, 디코딩 {m['decode_ms']}ms)")
        ok = [r for r in rows if r.get("hyp") is not None]
        tot_err = sum(Levenshtein.distance(normalize(r["ref"]), normalize(r["hyp"])) for r in ok)
        tot_len = sum(len(normalize(r["ref"])) for r in ok)
        report["stt"] = {"rows": rows, "n": len(rows), "missing": len(rows) - len(ok),
                         "cer_total": round(tot_err / max(1, tot_len), 4),
                         "end_to_final_ms_median": int(np.median([r["end_to_final_ms"] for r in ok])),
                         "end_to_final_ms_max": max(r["end_to_final_ms"] for r in ok),
                         "decode_ms_median": int(np.median([r["decode_ms"] for r in ok]))}
        addr_expect = {s: ("히요리" in s) for s in SENTENCES}
        report["addressed_correct"] = sum(1 for r in ok if r["addressed"] == addr_expect[r["ref"]])

        # 2) TTS 재생 중 정지 키워드
        async def during_tts(text, rate=1.0):
            pcm, speech_end, _ = await synth16(c, text, rate)
            await c.drain()
            await ws.send(json.dumps({"type": "tts_playback", "event": "start", "utt_id": "u1",
                                      "text": TTS_PLAYING_TEXT, "pos_ms": 0}))
            await c.send_pcm(silence(0.3), epoch)
            t_send0 = time.perf_counter()
            await c.send_pcm(np.concatenate([pcm, silence(1.2)]), epoch)
            hit, got = await c.wait_for(lambda m: m["type"] == "transcript" and m["kind"] == "final", 8)
            await ws.send(json.dumps({"type": "tts_playback", "event": "end", "utt_id": "u1"}))
            kw = [(t, m) for t, m in got if m["type"] == "transcript" and m["kind"] == "keyword"]
            first_kw = kw[0] if kw else None
            fin = hit[1] if hit else None
            return {
                "text": text, "final": fin and fin["text"], "flags": fin and fin["flags"],
                "keyword_event": bool(first_kw),
                "speech_start_to_keyword_ms": int((first_kw[0] - t_send0) * 1000) if first_kw else None,
                "speech_start_to_final_ms": int((hit[0] - t_send0) * 1000) if hit else None,
                "speech_len_ms": int(speech_end * 1000),
            }

        stop_rows = [await during_tts(s) for s in STOPS]
        non_rows = [await during_tts(s) for s in NON_STOPS]
        for r in stop_rows + non_rows:
            print("  재생 중:", r["text"], "→", r["final"], "키워드" if r["flags"] and r["flags"]["is_stop_keyword"] else "-",
                  r["speech_start_to_keyword_ms"], r["speech_start_to_final_ms"])
        report["stop_keyword"] = {
            "rows": stop_rows,
            "detected": sum(1 for r in stop_rows if r["flags"] and r["flags"]["is_stop_keyword"]
                            and not r["flags"]["echo_suspected"]),
            "n": len(stop_rows)}
        report["non_stop"] = {
            "rows": non_rows,
            "false_trigger": sum(1 for r in non_rows if r["flags"] and r["flags"]["is_stop_keyword"]),
            "n": len(non_rows)}

        # 3) 에코: 재생 중인 TTS 문장 자체가 마이크로 들어온 경우
        pcm, _, _ = await synth16(c, TTS_PLAYING_TEXT)
        await c.drain()
        await ws.send(json.dumps({"type": "tts_playback", "event": "start", "utt_id": "u2",
                                  "text": TTS_PLAYING_TEXT, "pos_ms": 0}))
        await c.send_pcm(np.concatenate([silence(0.3), pcm, silence(1.2)]), epoch)
        hits = []
        while True:
            hit, _ = await c.wait_for(lambda m: m["type"] == "transcript" and m["kind"] == "final", 4)
            if not hit:
                break
            hits.append(hit[1])
        await ws.send(json.dumps({"type": "tts_playback", "event": "end", "utt_id": "u2"}))
        report["echo"] = {"segments": [{"text": m["text"], "echo": m["flags"]["echo_suspected"],
                                        "score": m["flags"]["echo_score"]} for m in hits],
                          "all_flagged": bool(hits) and all(m["flags"]["echo_suspected"] for m in hits)}
        # 재생 중 "그만 말해"가 TTS 문장에 들어 있는 경우(자기 목소리 키워드)
        self_kw_text = "알겠어, 이제 그만 말해 볼게."
        pcm, _, _ = await synth16(c, self_kw_text)
        await c.drain()
        await ws.send(json.dumps({"type": "tts_playback", "event": "start", "utt_id": "u3",
                                  "text": self_kw_text, "pos_ms": 0}))
        await c.send_pcm(np.concatenate([silence(0.3), pcm, silence(1.2)]), epoch)
        allm = []
        while True:
            hit, got = await c.wait_for(lambda m: m["type"] == "transcript" and m["kind"] == "final", 4)
            allm += [m for _, m in got if m["type"] == "transcript"]
            if not hit:
                break
        await ws.send(json.dumps({"type": "tts_playback", "event": "end", "utt_id": "u3"}))
        kw_events = [m for m in allm if m["kind"] == "keyword"]
        finals = [m for m in allm if m["kind"] == "final"]
        report["echo_self_keyword"] = {
            "finals": [{"text": m["text"], "stop": m["flags"]["is_stop_keyword"], "echo": m["flags"]["echo_suspected"]}
                       for m in finals],
            "keyword_events_sent": len(kw_events),
            "would_stop": any(m["flags"]["is_stop_keyword"] and not m["flags"]["echo_suspected"] for m in finals)}
        print("  에코:", report["echo"], report["echo_self_keyword"])

        # 4) 마이크 끔 → 진행 중 결과 폐기(epoch)
        pcm, speech_end, _ = await synth16(c, "이 문장은 버려져야 합니다.")
        await c.drain()
        # 빠르게 보내 발화 종료(VAD)까지 처리시키고, 디코딩이 끝나기 전에 마이크를 끈다
        await c.send_pcm(np.concatenate([silence(0.3), pcm, silence(0.8)]), epoch, realtime=False)
        await ws.send(json.dumps({"type": "rpc", "req_id": "off", "method": "mic_state",
                                  "params": {"on": False, "epoch": epoch + 1}}))
        hit, got = await c.wait_for(lambda m: m["type"] == "transcript", 4)
        report["mic_off_events"] = [m.get("event") or m.get("kind") for _, m in got]
        report["mic_off_inflight_dropped"] = hit is None
        # 끈 상태에서 보낸 오디오, 다시 켠 뒤 옛 epoch로 보낸 오디오도 버려져야 함
        await c.send_pcm(np.concatenate([pcm, silence(1.2)]), epoch + 1, realtime=False)
        hit2, _ = await c.wait_for(lambda m: m["type"] == "transcript", 3)
        epoch += 2
        await c.rpc("mic_state", on=True, epoch=epoch)
        await c.send_pcm(np.concatenate([pcm, silence(1.2)]), epoch - 2, realtime=False)
        hit3, _ = await c.wait_for(lambda m: m["type"] == "transcript", 3)
        await c.send_pcm(np.concatenate([silence(0.3), pcm, silence(1.2)]), epoch)
        hit4, _ = await c.wait_for(lambda m: m["type"] == "transcript" and m["kind"] == "final", 6)
        report["mic_epoch"] = {"inflight_dropped": hit is None, "audio_while_off_dropped": hit2 is None,
                               "old_epoch_audio_dropped": hit3 is None,
                               "new_epoch_works": bool(hit4) and hit4[1]["epoch"] == epoch}
        print("  epoch:", report["mic_epoch"])

        # 5) TTS 목록·속도·볼륨
        eng = await c.rpc("list_engines")
        vo = await c.rpc("list_voices", engine="winrt_onecore")
        report["tts"] = {"engines": eng, "voices": vo["voices"]}
        meas = []
        for rate, vol in [(1.0, 1.0), (1.5, 1.0), (0.75, 1.0), (1.0, 0.4)]:
            r = await c.rpc("synthesize", text="안녕! 오늘 하루는 어땠어? 나는 네 목소리가 궁금했어.",
                            engine="winrt_onecore", rate=rate, volume=vol)
            p, _sr = A.parse_wav(base64.b64decode(r["wav_b64"]))
            meas.append({"rate": rate, "volume": vol, "duration_ms": r["duration_ms"],
                         "rms_dbfs": round(A.rms_dbfs(p), 1), "synth_ms": r["synth_ms"],
                         "words": len(r["words"]), "envelope_frames": len(r["envelope"])})
        report["tts"]["measure"] = meas
        await c.rpc("shutdown")
        await ws.close()
    finally:
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
    report["sidecar_exit_code"] = proc.returncode
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=1)
    print(json.dumps({k: v for k, v in report.items() if k not in ("stt", "tts", "non_stop", "stop_keyword")},
                     ensure_ascii=False, indent=1))
    s = report["stt"]
    print(f"STT CER {s['cer_total']*100:.1f}% / 누락 {s['missing']} / 발화끝→결과 중앙값 {s['end_to_final_ms_median']}ms "
          f"(최대 {s['end_to_final_ms_max']}) / 디코딩 중앙값 {s['decode_ms_median']}ms")
    print(f"정지 키워드 {report['stop_keyword']['detected']}/{report['stop_keyword']['n']}, "
          f"오탐 {report['non_stop']['false_trigger']}/{report['non_stop']['n']}")
    print("TTS:", report["tts"]["measure"])


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--json")
    ap.add_argument("--log", default=os.path.join(os.environ.get("TEMP", "."), "voice-eval-sidecar.log"))
    asyncio.run(main(ap.parse_args()))
