param([switch] $BackendOnly)

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path

function Invoke-TabKeepCheck {
    param([string] $Command, [string[]] $Arguments)
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Check failed ($LASTEXITCODE): $Command $Arguments"
    }
}

function Test-TabKeepBackend {
    $python = if ($env:TABKEEP_PYTHON) { $env:TABKEEP_PYTHON }
        elseif ($env:CONDA_PREFIX) { Join-Path $env:CONDA_PREFIX "python.exe" }
        elseif (Get-Command conda -ErrorAction SilentlyContinue) {
            $output = conda run -n tabkeep python -c "import sys; print(sys.executable)"
            if ($LASTEXITCODE) { throw "Activate the backend environment or set TABKEEP_PYTHON" }
            ($output | Select-Object -Last 1).Trim()
        } else { "python" }
    Push-Location -LiteralPath (Join-Path $Root "backend")
    try {
        $env:TABKEEP_DATA_DIR = Join-Path $Root (".tmp/p0-" + [guid]::NewGuid().ToString("N"))
        $env:TABKEEP_DISABLE_AUTH = "0"
        $env:PYTHONUTF8 = "1"
        $env:OPENBLAS_NUM_THREADS = "1"
        $env:OMP_NUM_THREADS = "1"
        Invoke-TabKeepCheck $python @("-B", "-m", "unittest", "discover", "-s", "tests")
    } finally { Pop-Location }
}

# Run in a separate pwsh process. Keep the memory-heavy stages sequential.
if ($BackendOnly) { Test-TabKeepBackend; return }
Push-Location -LiteralPath $Root
try {
    $version = (Get-Content -Raw desktop/src-tauri/tauri.conf.json | ConvertFrom-Json).version
    foreach ($file in @("desktop/package.json", "extension/package.json")) {
        if ((Get-Content -Raw $file | ConvertFrom-Json).version -ne $version) {
            throw "Version mismatch in $file"
        }
    }
    if ((Get-Content -Raw backend/main.py) -notmatch ('(?m)^APP_VERSION = "' + [regex]::Escape($version) + '"\s*$') -or
        (Get-Content -Raw desktop/src-tauri/Cargo.toml) -notmatch ('(?m)^version = "' + [regex]::Escape($version) + '"\s*$')) {
        throw "Backend or Cargo version differs from $version"
    }
    Invoke-TabKeepCheck "pnpm" @("--dir", "extension", "typecheck")
    Invoke-TabKeepCheck "pnpm" @("--dir", "extension", "test")
    Test-TabKeepBackend
    Push-Location -LiteralPath "desktop"
    try {
        $env:CARGO_BUILD_JOBS = "1"
        Invoke-TabKeepCheck "pwsh" @("-NoProfile", "-File", "scripts/with-msvc.ps1", "cargo", "test",
            "--manifest-path", "src-tauri/Cargo.toml", "--locked", "--offline", "--lib")
    } finally { Pop-Location }
    $env:RAYON_NUM_THREADS = "1"
    $env:PARCEL_WORKERS = "1"
    Invoke-TabKeepCheck "pnpm" @("--dir", "desktop", "build")
    Invoke-TabKeepCheck "pnpm" @("--dir", "extension", "build")
    $manifest = Get-Content -Raw extension/build/chrome-mv3-prod/manifest.json | ConvertFrom-Json
    if ($manifest.version -ne $version -or $manifest.incognito -ne "not_allowed" -or
        $manifest.permissions -contains "history" -or $manifest.optional_permissions -notcontains "history" -or
        $manifest.permissions -contains "bookmarks" -or $manifest.optional_permissions -notcontains "bookmarks") {
        throw "Unexpected production extension version or permissions"
    }
    Write-Output "TabKeep $version checks passed. No installer was built."
} finally { Pop-Location }
