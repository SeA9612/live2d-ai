# Live2D Cubism SDK for Web 5-r.5 를 받아 vendor\cubism\ 에 넣는다. (무료, 라이선스 동의 필요)
# 사용: powershell -ExecutionPolicy Bypass -File tools\setup\get-cubism.ps1 [-AcceptLicense]
# Cubism Core는 "Live2D Proprietary Software License", Framework는 "Live2D Open Software License"를 따른다.
# 개인·소규모 사업자(직전 연 매출 1천만 엔 미만)는 무료. 저장소에는 올리지 않는다(.gitignore).
param([switch]$AcceptLicense)
$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$vendor = Join-Path $root "vendor\cubism"
$version = "5-r.5"
$url = "https://cubism.live2d.com/sdk-web/bin/CubismSdkForWeb-$version.zip"

if ((Test-Path (Join-Path $vendor "Core\live2dcubismcore.min.js")) -and (Test-Path (Join-Path $vendor "Framework\src"))) {
  Write-Host "Cubism SDK가 이미 있습니다: $vendor"
  exit 0
}

if (-not $AcceptLicense) {
  Write-Host "Cubism SDK for Web 을 받으려면 아래 라이선스에 동의해야 합니다."
  Write-Host "  https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html"
  Write-Host "  https://www.live2d.com/eula/live2d-open-software-license-agreement_en.html"
  $a = Read-Host "동의하면 Y 를 입력하세요"
  if ($a -ne "Y" -and $a -ne "y") { Write-Host "동의하지 않아 중단합니다."; exit 1 }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("cubism-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Force $tmp | Out-Null
try {
  $zip = Join-Path $tmp "sdk.zip"
  Write-Host "내려받는 중: $url"
  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $sdk = Get-ChildItem $tmp -Directory | Where-Object { $_.Name -like "CubismSdkForWeb*" } | Select-Object -First 1
  if (-not $sdk) { throw "압축 안에서 SDK 폴더를 찾지 못했습니다." }
  New-Item -ItemType Directory -Force $vendor | Out-Null
  foreach ($item in "Core", "Framework", "LICENSE.md", "NOTICE.md", "CHANGELOG.md") {
    Copy-Item -Recurse -Force (Join-Path $sdk.FullName $item) $vendor
  }
  Write-Host "완료: $vendor"
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
