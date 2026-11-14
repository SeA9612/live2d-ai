# 라이브 2D AI 설치 스크립트 (모두 무료 항목만 설치)
# 사용: powershell -ExecutionPolicy Bypass -File setup.ps1
# 미리 필요: Node.js LTS, Python 3.12, (선택) Git.  설치: winget install OpenJS.NodeJS.LTS Python.Python.3.12
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Need($cmd, $hint) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "$cmd 가 없습니다. $hint" }
}
Need node "winget install OpenJS.NodeJS.LTS 로 설치하세요."
Need npm  "Node.js 설치에 포함됩니다."

Write-Host "`n[1/5] 프로그램 의존성 설치 (npm)"
npm ci --no-fund --no-audit
if ($LASTEXITCODE -ne 0) { throw "npm 설치 실패" }

Write-Host "`n[2/5] Live2D Cubism SDK for Web (라이선스 동의 필요)"
& powershell -ExecutionPolicy Bypass -File "tools\setup\get-cubism.ps1"
if ($LASTEXITCODE -ne 0) { throw "Cubism SDK 준비 실패" }

Write-Host "`n[3/5] 캐릭터 렌더러 빌드"
npm run build:renderer
if ($LASTEXITCODE -ne 0) { throw "렌더러 빌드 실패" }

Write-Host "`n[4/5] 캐릭터 모델 히요리 (Live2D 공식 무료 샘플, 규약 동의 필요)"
& powershell -ExecutionPolicy Bypass -File "tools\setup\get-hiyori.ps1"
if ($LASTEXITCODE -ne 0) { Write-Warning "모델 준비 실패: 나중에 tools\setup\get-hiyori.ps1 을 다시 실행하세요." }

Write-Host "`n[5/5] 음성 인식·음성 합성 준비 (Whisper 모델 약 1.6GB 다운로드)"
& powershell -ExecutionPolicy Bypass -File "voice\setup.ps1"
if ($LASTEXITCODE -ne 0) { Write-Warning "음성 준비 실패: 채팅은 쓸 수 있습니다. 나중에 voice\setup.ps1 을 다시 실행하세요." }

Write-Host "`n설치 완료. 실행: start.cmd (또는 npm.cmd start)"
Write-Host "AI 연결: Claude Code 또는 Codex 앱에 구독 계정으로 로그인되어 있어야 합니다. 설정 > AI 연결 에서 확인하세요."
