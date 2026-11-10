# 무료 공개 모델을 voice/models/ 아래로 받는다(약 1.6GB). 이미 있으면 건너뛴다.
import sys
from pathlib import Path
from huggingface_hub import snapshot_download

ROOT = Path(__file__).resolve().parent.parent
MODELS = ROOT / "models"
WHISPER_REPO = "mobiuslabsgmbh/faster-whisper-large-v3-turbo"


def main():
    dest = MODELS / "faster-whisper-large-v3-turbo"
    if (dest / "model.bin").exists():
        print(f"이미 있음: {dest}")
        return 0
    dest.mkdir(parents=True, exist_ok=True)
    print(f"받는 중: {WHISPER_REPO} → {dest}")
    snapshot_download(WHISPER_REPO, local_dir=str(dest),
                      allow_patterns=["*.bin", "*.json", "*.txt"])
    print("완료")
    return 0


if __name__ == "__main__":
    sys.exit(main())
