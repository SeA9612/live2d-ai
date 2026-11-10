# 설치 확인: 패키지·GPU·모델·TTS 음성. setup.ps1 마지막에 실행된다.
import asyncio
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from voice_core import cuda_dll, tts  # noqa: E402
from voice_core.stt import default_model_dir  # noqa: E402


def main():
    ok = True
    cuda_dll.register()
    import ctranslate2
    n = ctranslate2.get_cuda_device_count()
    print(f"CUDA 장치: {n}개" + ("" if n else " (CPU로 인식합니다, 느림)"))
    model = os.path.join(default_model_dir(), "model.bin")
    if os.path.exists(model):
        print(f"STT 모델: 있음 ({os.path.getsize(model) // 1_000_000} MB)")
    else:
        print("STT 모델: 없음 → tools/download_models.py 실행 필요")
        ok = False
    tts.load_builtin()
    for e in tts.list_engines():
        voices = [v.name for v in tts.get(e["id"]).list_voices()] if e["available"] else []
        print(f"TTS {e['id']}: {'사용 가능' if e['available'] else '사용 불가'} {voices}")
    r = asyncio.run(tts.synthesize("설치 확인", "winrt_onecore"))
    print(f"TTS 합성: {r.engine} {r.duration_ms}ms")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
