param(
  [string] $PythonExe = "",
  [switch] $InstallDependencies,
  [switch] $SkipSmokeTest,
  [switch] $ReuseExisting,
  [switch] $Clean,
  [int] $SmokeTimeoutSeconds = 180
)

$ErrorActionPreference = "Stop"

$Root = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")
$BackendDir = Join-Path $Root.Path "backend"
$ReleaseDir = Join-Path $Root.Path ".release\backend"
$WorkDir = Join-Path $ReleaseDir "build"
$DistDir = Join-Path $ReleaseDir "dist"
$SpecPath = Join-Path $BackendDir "tabkeep_backend.spec"
$PackageDir = Join-Path $DistDir "tabkeep-backend"
$ExecutablePath = Join-Path $PackageDir "tabkeep-backend.exe"
$RuntimeDir = Join-Path $PackageDir "backend-runtime"

. (Join-Path $PSScriptRoot "resolve-python.ps1")

function Get-RustTargetTriple {
  $rustc = Get-Command rustc -ErrorAction SilentlyContinue
  if (-not $rustc) {
    throw "rustc was not found; the Tauri sidecar target triple cannot be resolved."
  }

  $version = & $rustc.Source -vV
  $hostLine = $version | Where-Object { $_ -like "host:*" } | Select-Object -First 1
  if (-not $hostLine) {
    throw "rustc -vV did not return a host target."
  }
  return $hostLine.Substring(5).Trim()
}

function Invoke-BackendSmokeTest {
  param(
    [string] $Executable,
    [string] $DataDir,
    [int] $TimeoutSeconds
  )

  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  $stdoutPath = Join-Path $ReleaseDir "smoke-stdout.log"
  $stderrPath = Join-Path $ReleaseDir "smoke-stderr.log"
  Remove-Item -LiteralPath $stdoutPath, $stderrPath -Force -ErrorAction SilentlyContinue
  $oldDataDir = $env:TABKEEP_DATA_DIR
  $oldBackendPort = $env:TABKEEP_BACKEND_PORT
  $portProbe = [System.Net.Sockets.TcpListener]::new(
    [System.Net.IPAddress]::Loopback,
    0
  )
  $portProbe.Start()
  $smokePort = $portProbe.LocalEndpoint.Port
  $portProbe.Stop()
  $env:TABKEEP_DATA_DIR = $DataDir
  $env:TABKEEP_BACKEND_PORT = [string] $smokePort
  $process = $null
  $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $process = Start-Process `
      -FilePath $Executable `
      -WorkingDirectory (Split-Path -Parent $Executable) `
      -WindowStyle Hidden `
      -RedirectStandardOutput $stdoutPath `
      -RedirectStandardError $stderrPath `
      -PassThru

    $ready = $false
    for ($attempt = 0; $attempt -lt ($TimeoutSeconds * 2); $attempt += 1) {
      if ($process.HasExited) {
        $stderrTail = Get-Content -LiteralPath $stderrPath -Tail 20 -ErrorAction SilentlyContinue
        throw "The backend exited before the health check, exitCode=$($process.ExitCode).`n$stderrTail"
      }
      try {
        $response = Invoke-RestMethod -Uri "http://127.0.0.1:$smokePort/" -TimeoutSec 2
        if ($response.version -eq (Get-Content -LiteralPath (Join-Path $Root.Path "VERSION") -Raw).Trim()) {
          $ready = $true
          break
        }
        Start-Sleep -Milliseconds 500
      } catch {
        Start-Sleep -Milliseconds 500
      }
    }

    if (-not $ready) {
      $stderrTail = Get-Content -LiteralPath $stderrPath -Tail 20 -ErrorAction SilentlyContinue
      throw "The backend executable did not pass its health check within $TimeoutSeconds seconds.`n$stderrTail"
    }

    $readerResponse = Invoke-WebRequest -Uri "http://127.0.0.1:$smokePort/reader/" -TimeoutSec 10 -UseBasicParsing
    $readerScriptMatch = [regex]::Match($readerResponse.Content, 'src="(/reader/assets/[^"]+\.js)"')
    if ($readerResponse.StatusCode -ne 200 -or -not $readerScriptMatch.Success) {
      throw "The backend executable did not serve the packaged news reader at /reader/."
    }
    $readerScriptPath = $readerScriptMatch.Groups[1].Value
    $null = Invoke-WebRequest -Uri "http://127.0.0.1:$smokePort$readerScriptPath" -TimeoutSec 10 -UseBasicParsing

    $elapsedSeconds = [Math]::Round($stopwatch.Elapsed.TotalSeconds, 1)
    Write-Host "Backend smoke test passed: version=$($response.version), reader=/reader/, startup=${elapsedSeconds}s" -ForegroundColor Green
  } finally {
    $stopwatch.Stop()
    if ($process -and -not $process.HasExited) {
      # 同时回收冒烟测试期间创建的子进程。
      $process.Kill($true)
      $process.WaitForExit()
    }
    $env:TABKEEP_DATA_DIR = $oldDataDir
    $env:TABKEEP_BACKEND_PORT = $oldBackendPort
  }
}

$Python = Resolve-TabKeepPython -PythonExe $PythonExe
Write-Host "[TabKeep] Python: $Python" -ForegroundColor Cyan

Write-Host "[TabKeep] Building local news reader assets..." -ForegroundColor Cyan
& pnpm --dir (Join-Path $Root.Path "desktop") build:news-reader
if ($LASTEXITCODE -ne 0) {
  throw "News reader frontend build failed."
}

if ($InstallDependencies) {
  & $Python -m pip install -r (Join-Path $BackendDir "requirements-build.txt")
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to install backend build dependencies."
  }
}

& $Python -c "import PyInstaller"
if ($LASTEXITCODE -ne 0) {
  throw "PyInstaller is missing. Run this script again with -InstallDependencies."
}

if (-not ($ReuseExisting -and (Test-Path -LiteralPath $ExecutablePath))) {
  New-Item -ItemType Directory -Force -Path $WorkDir, $DistDir | Out-Null
  $pyInstallerArgs = @(
    "-m",
    "PyInstaller",
    "--noconfirm",
    "--workpath",
    $WorkDir,
    "--distpath",
    $DistDir
  )
  if ($Clean) {
    $pyInstallerArgs += "--clean"
  }
  $pyInstallerArgs += $SpecPath
  & $Python @pyInstallerArgs
  if ($LASTEXITCODE -ne 0) {
    throw "PyInstaller build failed."
  }
} else {
  Write-Host "[TabKeep] Reusing existing backend executable." -ForegroundColor Yellow
}
if (-not (Test-Path -LiteralPath $ExecutablePath)) {
  throw "Backend build completed without producing $ExecutablePath"
}

foreach ($resource in @("base_library.zip", "web_static\index.html", "ocr-components\manifest.json", "package.json")) {
  if (-not (Test-Path -LiteralPath (Join-Path $RuntimeDir $resource) -PathType Leaf)) {
    throw "Missing backend runtime resource: $resource"
  }
}

if (-not $SkipSmokeTest) {
  # 运行库可以放在联接目录，迁移测试必须使用独立、未重定向的数据目录。
  $smokeData = Join-Path $Root.Path (".tmp\release-smoke-" + [guid]::NewGuid().ToString("N") + "\backend\data")
  Invoke-BackendSmokeTest `
    -Executable $ExecutablePath `
    -DataDir $smokeData `
    -TimeoutSeconds $SmokeTimeoutSeconds
  if (-not (Test-Path -LiteralPath (Join-Path $smokeData "data-version.json"))) {
    throw "Packaged backend did not run the release data migration."
  }
}

$TargetTriple = Get-RustTargetTriple
$TauriBinaryDir = Join-Path $Root.Path "desktop\src-tauri\binaries"
$TauriBinary = Join-Path $TauriBinaryDir "tabkeep-backend-$TargetTriple.exe"
New-Item -ItemType Directory -Force -Path $TauriBinaryDir | Out-Null
Copy-Item -LiteralPath $ExecutablePath -Destination $TauriBinary -Force

$sizeMb = [Math]::Round((Get-ChildItem -LiteralPath $PackageDir -File -Recurse | Measure-Object Length -Sum).Sum / 1MB, 1)
Write-Host "[TabKeep] Backend built: $ExecutablePath ($sizeMb MB)" -ForegroundColor Green
Write-Host "[TabKeep] Tauri sidecar: $TauriBinary" -ForegroundColor Green
