param(
  [string] $CacheRoot = "",
  [string] $PaddleOcrRepoRoot = "",
  [string] $PaddleInferenceRoot = "",
  [string] $OpenCvBuildRoot = "",
  [string] $ModelRoot = "",
  [string] $BuildRoot = "",
  [string] $PythonExe = ""
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "resolve-python.ps1")
$Python = Resolve-TabKeepPython -PythonExe $PythonExe

$Root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$ReleaseRoot = Join-Path $Root ".release\ocr-v6"
if (-not $CacheRoot) { $CacheRoot = Join-Path $ReleaseRoot "cache" }
if (-not $PaddleOcrRepoRoot) { $PaddleOcrRepoRoot = Join-Path $CacheRoot "PaddleOCR-v3.8.0" }
if (-not $PaddleInferenceRoot) { $PaddleInferenceRoot = Join-Path $CacheRoot "paddle_inference" }
if (-not $OpenCvBuildRoot) { $OpenCvBuildRoot = Join-Path $CacheRoot "opencv\opencv\build" }
if (-not $ModelRoot) { $ModelRoot = Join-Path $CacheRoot "models" }
if (-not $BuildRoot) { $BuildRoot = Join-Path $ReleaseRoot "cpp-build" }

$CppRoot = Join-Path $PaddleOcrRepoRoot "deploy\cpp_infer"
$PackageRoot = Join-Path $ReleaseRoot "package"
$PatchPath = Join-Path $PSScriptRoot "patches\ppocr-v3.8-windows.patch"
$WithMsvc = Join-Path $Root "desktop\scripts\with-msvc.ps1"

function Get-Archive([string] $Name, [string] $Url) {
  $path = Join-Path $CacheRoot $Name
  if (-not (Test-Path -LiteralPath $path) -or (Get-Item -LiteralPath $path).Length -lt 1024) {
    New-Item -ItemType Directory -Force -Path $CacheRoot | Out-Null
    Write-Host "[TabKeep] Downloading $Name" -ForegroundColor Cyan
    Invoke-WebRequest -Uri $Url -OutFile $path
  }
  return $path
}

function Expand-Tar([string] $Archive, [string] $Destination) {
  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  & tar.exe -xf $Archive -C $Destination
  if ($LASTEXITCODE -ne 0) { throw "Failed to extract archive: $Archive" }
}

function Find-7Zip {
  foreach ($name in @("7z.exe", "7za.exe")) {
    $command = Get-Command $name -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
  }
  foreach ($candidate in @(
    "C:\Program Files\7-Zip\7z.exe",
    "C:\Program Files (x86)\7-Zip\7z.exe",
    "E:\7-Zip\7z.exe"
  )) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  throw "Extracting the official OpenCV Windows archive requires 7-Zip."
}

function Copy-RequiredFile([string] $Name, [string[]] $Candidates, [string] $Destination) {
  foreach ($candidate in $Candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      Copy-Item -LiteralPath $candidate -Destination (Join-Path $Destination $Name) -Force
      return
    }
  }
  throw "Required PP-OCRv6 runtime file was not found: $Name"
}

. (Join-Path $Root 'desktop/scripts/resolve-msvc.ps1')
$vcvars = Find-VcVars64
if (-not $vcvars) { throw "MSVC x64 tools not found." }
$msvcRoot = [IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $vcvars) '../../..'))

if ($env:OS -ne "Windows_NT") { throw "PP-OCRv6 packaging currently supports Windows x64 only." }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw "Git is required to download PaddleOCR source." }
if (-not (Get-Command cmake -ErrorAction SilentlyContinue)) { throw "CMake is required to build the PaddleOCR Windows runtime." }

New-Item -ItemType Directory -Force -Path $CacheRoot, $ReleaseRoot | Out-Null

if (-not (Test-Path -LiteralPath $PaddleOcrRepoRoot)) {
  & git clone --depth 1 --branch v3.8.0 https://github.com/PaddlePaddle/PaddleOCR.git $PaddleOcrRepoRoot
  if ($LASTEXITCODE -ne 0) { throw "Failed to download PaddleOCR v3.8.0 source." }
}
if (-not (Test-Path -LiteralPath (Join-Path $CppRoot "CMakeLists.txt"))) {
  throw "PaddleOCR C++ source was not found at $CppRoot"
}

$patchAlreadyApplied = Select-String -LiteralPath (Join-Path $CppRoot "src\utils\utility.cc") -Pattern "FindFirstFileA\(search_path.c_str\(\), &entry_data\)" -Quiet
if (-not $patchAlreadyApplied) {
  & git -C $PaddleOcrRepoRoot apply $PatchPath
  if ($LASTEXITCODE -ne 0) { throw "Failed to apply the Windows compatibility patch to PaddleOCR." }
}

if (-not (Test-Path -LiteralPath (Join-Path $PaddleInferenceRoot "paddle\include\paddle_inference_api.h"))) {
  $paddleZip = Get-Archive "paddle_inference_3.0.0_windows_cpu.zip" "https://paddle-inference-lib.bj.bcebos.com/3.0.0/cxx_c/Windows/CPU/x86-64_avx-mkl-vs2019/paddle_inference.zip"
  $extractRoot = Join-Path $CacheRoot "paddle-inference-extract"
  New-Item -ItemType Directory -Force -Path $extractRoot | Out-Null
  Expand-Archive -LiteralPath $paddleZip -DestinationPath $extractRoot -Force
  $found = Get-ChildItem -LiteralPath $extractRoot -Directory -Recurse | Where-Object {
    Test-Path -LiteralPath (Join-Path $_.FullName "paddle\include\paddle_inference_api.h")
  } | Select-Object -First 1
  if (-not $found) { throw "The Paddle Inference archive did not contain the expected Windows runtime." }
  $PaddleInferenceRoot = $found.FullName
}

if (-not (Test-Path -LiteralPath (Join-Path $OpenCvBuildRoot "x64\vc16\lib\opencv_world470.lib"))) {
  $opencvExe = Get-Archive "opencv-4.7.0-windows.exe" "https://github.com/opencv/opencv/releases/download/4.7.0/opencv-4.7.0-windows.exe"
  $opencvExtractRoot = Join-Path $CacheRoot "opencv-extract"
  New-Item -ItemType Directory -Force -Path $opencvExtractRoot | Out-Null
  $sevenZip = Find-7Zip
  & $sevenZip x $opencvExe "-o$opencvExtractRoot" -y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to extract the official OpenCV Windows package." }
  $found = Get-ChildItem -LiteralPath $opencvExtractRoot -Directory -Recurse | Where-Object {
    Test-Path -LiteralPath (Join-Path $_.FullName "x64\vc16\lib\opencv_world470.lib")
  } | Select-Object -First 1
  if (-not $found) { throw "OpenCV 4.7.0 libraries were not found after extraction." }
  $OpenCvBuildRoot = $found.FullName
}

$detModel = Join-Path $ModelRoot "PP-OCRv6_small_det_infer"
$recModel = Join-Path $ModelRoot "PP-OCRv6_small_rec_infer"
foreach ($model in @(
  @{ Name = "PP-OCRv6_small_det_infer"; Path = $detModel },
  @{ Name = "PP-OCRv6_small_rec_infer"; Path = $recModel }
)) {
  if (-not (Test-Path -LiteralPath (Join-Path $model.Path "inference.json"))) {
    $archive = Get-Archive "$($model.Name).tar" "https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/$($model.Name).tar"
    Expand-Tar $archive $ModelRoot
  }
}

$thirdParty = Join-Path $CppRoot "third_party"
foreach ($dependency in @("abseil-cpp", "clipper_ver6.4.2", "nlohmann")) {
  $dependencyPath = Join-Path $thirdParty $dependency
  $dependencyBuildFile = if ($dependency -eq "clipper_ver6.4.2") {
    Join-Path $dependencyPath "cpp\CMakeLists.txt"
  } else {
    Join-Path $dependencyPath "CMakeLists.txt"
  }
  if (-not (Test-Path -LiteralPath $dependencyBuildFile) -and $dependency -ne "nlohmann") {
    $archive = Get-Archive "$dependency.tgz" "https://paddle-model-ecology.bj.bcebos.com/paddlex/cpp/libs/$dependency.tgz"
    Expand-Tar $archive $dependencyPath
  }
  if ($dependency -eq "nlohmann" -and -not (Test-Path -LiteralPath (Join-Path $dependencyPath "json.hpp"))) {
    $archive = Get-Archive "nlohmann.tgz" "https://paddle-model-ecology.bj.bcebos.com/paddlex/cpp/libs/nlohmann.tgz"
    Expand-Tar $archive $dependencyPath
  }
}

Write-Host "[TabKeep] Configuring PP-OCRv6 Windows runtime..." -ForegroundColor Cyan
& $WithMsvc cmake -S $CppRoot -B $BuildRoot `
  "-DPADDLE_LIB=$PaddleInferenceRoot" `
  "-DOPENCV_DIR=$OpenCvBuildRoot" `
  -DWITH_GPU=OFF -DWITH_MKL=ON -DCMAKE_BUILD_TYPE=Release
if ($LASTEXITCODE -ne 0) { throw "PP-OCRv6 CMake configuration failed." }

Write-Host "[TabKeep] Building PP-OCRv6 Windows runtime..." -ForegroundColor Cyan
& $WithMsvc cmake --build $BuildRoot --config Release
if ($LASTEXITCODE -ne 0) { throw "PP-OCRv6 C++ build failed." }

$fullPackagePath = [System.IO.Path]::GetFullPath($PackageRoot)
$fullReleasePath = [System.IO.Path]::GetFullPath($ReleaseRoot)
if ([System.IO.Directory]::GetParent($fullPackagePath).FullName -ne $fullReleasePath) {
  throw "Refusing to replace an OCR package outside the generated release directory."
}
if (Test-Path -LiteralPath $PackageRoot) { Remove-Item -LiteralPath $PackageRoot -Recurse -Force }
New-Item -ItemType Directory -Force -Path $PackageRoot | Out-Null

$ppocrExe = Get-ChildItem -LiteralPath $BuildRoot -Filter "ppocr.exe" -File -Recurse | Select-Object -First 1
if (-not $ppocrExe) { throw "PP-OCRv6 executable was not produced." }
Copy-Item -LiteralPath $ppocrExe.FullName -Destination (Join-Path $PackageRoot "ppocr.exe")

$inferenceLib = Join-Path $PaddleInferenceRoot "paddle\lib"
$mklLib = Join-Path $PaddleInferenceRoot "third_party\install\mklml\lib"
$oneDnnLib = Join-Path $PaddleInferenceRoot "third_party\install\onednn\lib"
$openCvDll = Get-ChildItem -LiteralPath $OpenCvBuildRoot -Filter "opencv_world470.dll" -File -Recurse | Select-Object -First 1
$abseilDll = Get-ChildItem -LiteralPath $BuildRoot -Filter "abseil_dll.dll" -File -Recurse | Select-Object -First 1
$clipperDll = Get-ChildItem -LiteralPath $BuildRoot -Filter "polyclipping.dll" -File -Recurse | Select-Object -First 1
Copy-RequiredFile "paddle_inference.dll" @((Join-Path $inferenceLib "paddle_inference.dll")) $PackageRoot
Copy-RequiredFile "common.dll" @((Join-Path $inferenceLib "common.dll")) $PackageRoot
Copy-RequiredFile "opencv_world470.dll" @($openCvDll.FullName) $PackageRoot
Copy-RequiredFile "abseil_dll.dll" @($abseilDll.FullName) $PackageRoot
Copy-RequiredFile "polyclipping.dll" @($clipperDll.FullName) $PackageRoot
Copy-RequiredFile "mklml.dll" @((Join-Path $mklLib "mklml.dll")) $PackageRoot
Copy-RequiredFile "libiomp5md.dll" @((Join-Path $mklLib "libiomp5md.dll")) $PackageRoot
Copy-RequiredFile "mkldnn.dll" @((Join-Path $oneDnnLib "mkldnn.dll")) $PackageRoot

$msvcRedistRoot = Join-Path $msvcRoot "VC\Redist\MSVC"
$msvcRedistVersion = Get-ChildItem -LiteralPath $msvcRedistRoot -Directory | Where-Object {
  $candidateX64 = Join-Path $_.FullName "x64"
  (Get-ChildItem -LiteralPath $candidateX64 -Directory -Filter "Microsoft.VC*.CRT" -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0
} | Sort-Object Name -Descending | Select-Object -First 1
if (-not $msvcRedistVersion) { throw "The Visual C++ x64 CRT redistributable directory was not found under $msvcRedistRoot" }
$x64RedistRoot = Join-Path $msvcRedistVersion.FullName "x64"
$crtRedist = Get-ChildItem -LiteralPath $x64RedistRoot -Directory -Filter "Microsoft.VC*.CRT" | Select-Object -First 1
$openmpRedist = Get-ChildItem -LiteralPath $x64RedistRoot -Directory -Filter "Microsoft.VC*.OpenMP" | Select-Object -First 1
if (-not $crtRedist -or -not $openmpRedist) {
  throw "The Visual C++ CRT or OpenMP x64 redistributable files were not found under $x64RedistRoot"
}
Get-ChildItem -LiteralPath $crtRedist.FullName -Filter "*.dll" -File | Copy-Item -Destination $PackageRoot -Force
Get-ChildItem -LiteralPath $openmpRedist.FullName -Filter "*.dll" -File | Copy-Item -Destination $PackageRoot -Force

$packageModels = Join-Path $PackageRoot "models"
New-Item -ItemType Directory -Force -Path $packageModels | Out-Null
Copy-Item -LiteralPath $detModel -Destination $packageModels -Recurse
Copy-Item -LiteralPath $recModel -Destination $packageModels -Recurse

Write-Host "[TabKeep] Preparing and testing PP-OCRv6 models..." -ForegroundColor Cyan
& $Python (Join-Path $PSScriptRoot "prepare_paddleocr_v6.py") --package $PackageRoot
if ($LASTEXITCODE -ne 0) { throw "PP-OCRv6 model preparation or recognition test failed." }

$licenseDir = Join-Path $PackageRoot "licenses"
New-Item -ItemType Directory -Force -Path $licenseDir | Out-Null
Copy-Item -LiteralPath (Join-Path $PaddleOcrRepoRoot "LICENSE") -Destination (Join-Path $licenseDir "PaddleOCR-LICENSE") -ErrorAction SilentlyContinue
Copy-Item -LiteralPath (Join-Path $PaddleOcrRepoRoot "deploy\cpp_infer\THIRD_PARTY_LICENSES") -Destination $licenseDir -Recurse -ErrorAction SilentlyContinue
Copy-Item -LiteralPath (Join-Path $OpenCvBuildRoot "..\LICENSE") -Destination (Join-Path $licenseDir "OpenCV-LICENSE") -ErrorAction SilentlyContinue

$manifest = [ordered]@{
  engine = "PP-OCRv6"
  modelTier = "small"
  models = @("PP-OCRv6_small_det", "PP-OCRv6_small_rec")
  paddleInference = "3.0.0 CPU"
  openCv = "4.7.0"
  msvcRuntime = $msvcRedistVersion.Name
}
$manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $PackageRoot "version.json") -Encoding utf8

$size = (Get-ChildItem -LiteralPath $PackageRoot -File -Recurse | Measure-Object -Property Length -Sum).Sum
Write-Host "[TabKeep] PP-OCRv6 package ready: $PackageRoot ($([math]::Round($size / 1MB)) MB)" -ForegroundColor Green
