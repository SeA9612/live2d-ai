# 음성 보조 프로세스 설치 스크립트. 무료 패키지와 무료 공개 모델만 받는다(유료 항목 없음).
# 사용: powershell -ExecutionPolicy Bypass -File voice\setup.ps1 [-Python <python.exe 경로>]
# 하는 일: voice\.venv 생성 → requirements.txt 설치 → Whisper 모델(약 1.6GB)을 voice\models\ 로 받기 → 설치 확인
param([string]$Python = "")
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$venv = Join-Path $here ".venv"
$py = Join-Path $venv "Scripts\python.exe"

if (-not (Test-Path $py)) {
  if (-not $Python) {
    $cand = Join-Path $env:LOCALAPPDATA "Programs\Python\Python312\python.exe"
    if (Test-Path $cand) { $Python = $cand }
  }
  Write-Host "가상환경 만드는 중: $venv"
  if ($Python) { & $Python -m venv $venv } else { & py -3.12 -m venv $venv }
  if ($LASTEXITCODE -ne 0) { throw "venv 생성 실패 (Python 3.12 필요)" }
}

& $py -m pip install --upgrade pip
& $py -m pip install --only-binary=:all: -r (Join-Path $here "requirements.txt")
if ($LASTEXITCODE -ne 0) { throw "패키지 설치 실패" }

& $py -X utf8 (Join-Path $here "tools\download_models.py")
if ($LASTEXITCODE -ne 0) { throw "모델 다운로드 실패" }

& $py -X utf8 (Join-Path $here "tools\selfcheck.py")
Write-Host "음성 보조 프로세스 설치 완료"