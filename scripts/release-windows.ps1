param(
  [string] $ReleaseNotes = "",
  [switch] $SignUpdate,
  [string] $PythonExe = "",
  [switch] $InstallDependencies,
  [switch] $CleanBackend,
  [switch] $SkipBackendSmokeTest
)

$ErrorActionPreference = "Stop"

$Root = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")
$backendScript = Join-Path $PSScriptRoot "release-backend.ps1"
$ocrScript = Join-Path $PSScriptRoot "build-paddleocr-v6.ps1"
$registerDataScript = Join-Path $PSScriptRoot "register-dev-data.ps1"

& node (Join-Path $PSScriptRoot "version.mjs")
if ($LASTEXITCODE) { throw "Version mismatch." }
if ($SignUpdate) {
  if (!$ReleaseNotes) { throw "Provide -ReleaseNotes path." }
  $ReleaseNotes = (Resolve-Path -LiteralPath $ReleaseNotes).Path
  & node (Join-Path $PSScriptRoot "sign-update.mjs") check
  if ($LASTEXITCODE) { throw "Missing or incorrect signing key." }
}
& $registerDataScript -RootPath $Root.Path

$backendArgs = @{}
if ($PythonExe) {
  $backendArgs.PythonExe = $PythonExe
}
if ($InstallDependencies) {
  $backendArgs.InstallDependencies = $true
}
if ($CleanBackend) {
  $backendArgs.Clean = $true
}
if ($SkipBackendSmokeTest) {
  $backendArgs.SkipSmokeTest = $true
}

Write-Host "[TabKeep] Building optional OCR archives..." -ForegroundColor Cyan
. (Join-Path $PSScriptRoot "resolve-python.ps1")
$Python = Resolve-TabKeepPython -PythonExe $PythonExe
if ($InstallDependencies) {
  & $Python -m pip install -r "$Root/backend/requirements-build.txt"
  if ($LASTEXITCODE) { throw "Failed to install OCR build dependencies." }
  $backendArgs.Remove("InstallDependencies")
}
& $ocrScript -PythonExe $PythonExe
if ($LASTEXITCODE -ne 0) {
  throw "PP-OCRv6 runtime build failed."
}

& $Python (Join-Path $PSScriptRoot "package_ocr.py")
if ($LASTEXITCODE) { throw "Optional OCR packaging failed." }

Write-Host "[TabKeep] Building backend sidecar..." -ForegroundColor Cyan
& $backendScript @backendArgs

Write-Host "[TabKeep] Building Windows desktop installer..." -ForegroundColor Cyan
Push-Location (Join-Path $Root.Path "desktop")
try {
  & pnpm tauri:build:nsis
  if ($LASTEXITCODE -ne 0) {
    throw "Tauri desktop build failed."
  }
} finally {
  Pop-Location
}

if ($SignUpdate) {
  & node (Join-Path $PSScriptRoot "sign-update.mjs") $ReleaseNotes
  if ($LASTEXITCODE) { throw "Update signing failed." }
}
Write-Host "[TabKeep] Windows release build completed." -ForegroundColor Green
