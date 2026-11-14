# Live2D 공식 샘플 모델 "히요리(한국어판)"를 받아 models-cache\hiyori_ko\ 에 푼다. (무료, 라이선스 동의 필요)
# 사용: powershell -ExecutionPolicy Bypass -File tools\setup\get-hiyori.ps1 [-AcceptLicense] [-Zip <이미 받은 hiyori_ko.zip>]
# 모델은 "Live2D 무료 소재 이용 허락 규약"을 따른다. 저장소에는 올리지 않는다(.gitignore의 models-cache/).
# 프로그램은 처음 실행할 때 이 폴더(또는 ..\자료\모델\hiyori_ko)에서 모델을 찾아 등록한다.
param([switch]$AcceptLicense, [string]$Zip = "")
$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$dest = Join-Path $root "models-cache\hiyori_ko"
$check = Join-Path $dest "hiyori_pro\runtime\hiyori_pro_t11.moc3"
$url = "https://cubism.live2d.com/sample-data/bin/hiyori/hiyori_ko.zip"

if (Test-Path $check) {
  Write-Host "히요리 모델이 이미 있습니다: $dest"
  exit 0
}
$local = Resolve-Path (Join-Path $root "..\자료\모델\hiyori_ko\hiyori_pro\runtime\hiyori_pro_t11.moc3") -ErrorAction SilentlyContinue
if ($local) {
  Write-Host "히요리 모델을 ..\자료\모델 에서 찾았습니다. 받지 않습니다."
  exit 0
}

if (-not $Zip -and -not $AcceptLicense) {
  Write-Host "Live2D 샘플 모델(히요리)을 받으려면 아래 규약에 동의해야 합니다."
  Write-Host "  https://www.live2d.com/eula/live2d-free-material-license-agreement_en.html"
  $a = Read-Host "동의하면 Y 를 입력하세요"
  if ($a -ne "Y" -and $a -ne "y") { Write-Host "동의하지 않아 중단합니다. 모델 없이 실행하면 설정 > 외형·움직임 > 가져오기에서 직접 고를 수 있습니다."; exit 1 }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("hiyori-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Force $tmp | Out-Null
try {
  if (-not $Zip) {
    $Zip = Join-Path $tmp "hiyori_ko.zip"
    Write-Host "내려받는 중: $url"
    Invoke-WebRequest -Uri $url -OutFile $Zip -UseBasicParsing
  }
  Expand-Archive -Path $Zip -DestinationPath $tmp -Force
  if (-not (Test-Path (Join-Path $tmp "hiyori_pro\runtime\hiyori_pro_t11.moc3"))) { throw "압축 안에서 hiyori_pro\runtime 을 찾지 못했습니다." }
  New-Item -ItemType Directory -Force $dest | Out-Null
  Copy-Item -Recurse -Force (Join-Path $tmp "hiyori_pro") $dest
  Write-Host "완료: $dest"
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
