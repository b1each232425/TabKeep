param(
  [ValidateSet("all", "backend", "extension", "desktop", "news-reader", "eval")]
  [string] $Only = "all",
  [switch] $NoBackend,
  [switch] $NoExtension,
  [switch] $NoDesktop,
  [switch] $NoEval,
  [switch] $EvaluationBackend,
  [switch] $DryRun
)

$ErrorActionPreference = "Stop"

$Root = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")
$TempDir = Join-Path $Root.Path ".tmp"
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

if (-not $DryRun) {
  & (Join-Path $PSScriptRoot "register-dev-data.ps1") -RootPath $Root.Path
}

# 日常开发也验证本机配对；只有专用评估服务显式关闭鉴权。
$BackendFlags = if ($EvaluationBackend) {
  '$env:TABKEEP_DISABLE_AUTH = "1"; $env:TABKEEP_ENABLE_NEWS_EVALUATION = "1"'
} else {
  '$env:TABKEEP_DISABLE_AUTH = "0"; $env:TABKEEP_ENABLE_NEWS_EVALUATION = "0"'
}

# 一次分配同批服务的端口，子进程共用结果，不向未知监听器发送凭据。
. (Join-Path $PSScriptRoot "dev-ports.ps1")
$StartDesktop = !$NoDesktop -and $Only -in @("all", "desktop", "eval")
$Ports = Get-TabKeepDevPorts -Backend (!$NoBackend -and $Only -in @("all", "backend")) `
  -Service $StartDesktop -Desktop ($StartDesktop -or $Only -eq "news-reader") `
  -Eval (!$NoEval -and $Only -eq "eval")
$DesktopCommand = "pnpm tauri:dev"
if ($StartDesktop -and ($Ports.Desktop -ne 38474 -or $Ports.Backend -ne 38471 -or $Ports.Service -ne 38472)) {
  $ConfigPath = Join-Path $TempDir "tauri-dev-$($Ports.Desktop).json"
  $DesktopCommand += ' --config "' + $ConfigPath + '"'
  if (!$DryRun) {
    $Base = Get-Content -LiteralPath (Join-Path $Root.Path "desktop/src-tauri/tauri.conf.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    $Csp = $Base.app.security.csp.Replace(":38471", ":$($Ports.Backend)").Replace(":38472", ":$($Ports.Service)")
    $Config = @{
      build = @{ devUrl = "http://localhost:$($Ports.Desktop)" }
      app = @{ security = @{ csp = $Csp } }
    }
    [IO.File]::WriteAllText($ConfigPath, ($Config | ConvertTo-Json -Depth 5 -Compress))
  }
}

# Windows 下保留浏览器子进程支持，同时让每个服务进程独立绑定端口。
$BackendCommand = if ($env:OS -eq "Windows_NT") {
  "python -m dev_server --port $($Ports.Backend)"
} else {
  "python -m uvicorn dev_app:app --host 127.0.0.1 --port $($Ports.Backend) --reload --no-access-log"
}
$AllTargets = @(
  @{
    Id = "backend"
    Name = "TabKeep Backend :$($Ports.Backend)"
    WorkingDirectory = Join-Path $Root.Path "backend"
    Command = "Initialize-CondaTabKeep; $BackendFlags; $BackendCommand"
  },
  @{
    Id = "extension"
    Name = "TabKeep Extension"
    WorkingDirectory = Join-Path $Root.Path "extension"
    Command = "pnpm exec plasmo dev"
  },
  @{
    Id = "desktop"
    Name = "TabKeep :$($Ports.Service) / http://localhost:$($Ports.Desktop)/news-reader/"
    WorkingDirectory = Join-Path $Root.Path "desktop"
    Command = $DesktopCommand
    Hidden = $true
  },
  @{
    Id = "news-reader"
    Name = "TabKeep News Reader http://localhost:$($Ports.Desktop)/news-reader/"
    WorkingDirectory = Join-Path $Root.Path "desktop"
    Command = "pnpm dev:news-reader"
    Hidden = $true
  },
  @{
    Id = "eval"
    Name = "TabKeep RAG Eval :$($Ports.Eval)"
    WorkingDirectory = Join-Path $Root.Path "desktop"
    Command = "pnpm exec vite --config vite.config.ts --host 127.0.0.1 --port $($Ports.Eval) --open /eval.html"
  }
)

function Test-TargetEnabled {
  param([hashtable] $Target)

  # 评估工作台需要同时打开桌面端，方便一边修改笔记一边验证 RAG。
  $EvalBundle = $Only -eq "eval" -and $Target.Id -in @("eval", "desktop")
  if ($Only -ne "all" -and -not $EvalBundle -and $Target.Id -ne $Only) {
    return $false
  }

  if ($NoBackend -and $Target.Id -eq "backend") {
    return $false
  }

  if ($NoExtension -and $Target.Id -eq "extension") {
    return $false
  }

  if ($NoDesktop -and $Target.Id -eq "desktop") {
    return $false
  }

  if ($Target.Id -eq "news-reader" -and $Only -ne "news-reader") { return $false }
  if (($NoEval -or $Only -ne "eval") -and $Target.Id -eq "eval") {
    return $false
  }

  return $true
}

function Start-TabKeepTarget {
  param([hashtable] $Target)

  $WorkingDirectory = Resolve-Path -LiteralPath $Target.WorkingDirectory
  $Name = $Target.Name
  $Command = $Target.Command
  $PlasmoGuardPath = Join-Path $Root.Path "scripts\plasmo-parcel-hmr-guard.cjs"

  if ($DryRun) {
    Write-Output "[$Name]"
    Write-Output "  cd $($WorkingDirectory.Path)"
    Write-Output "  TEMP=$TempDir"
    Write-Output "  $Command"
    return
  }

  $ChildScript = @"
`$host.UI.RawUI.WindowTitle = "$Name"
`$env:TEMP = "$TempDir"
`$env:TMP = "$TempDir"
`$env:TABKEEP_UI_PORT = "$($Ports.Desktop)"
`$env:TABKEEP_BACKEND_PORT = "$($Ports.Backend)"
`$env:TABKEEP_DESKTOP_PORT = "$($Ports.Service)"
`$env:VITE_TABKEEP_API_BASE_URL = "http://127.0.0.1:$($Ports.Backend)"
`$env:VITE_TABKEEP_DESKTOP_PORT = "$($Ports.Service)"
`$env:PLASMO_PUBLIC_TABKEEP_BACKEND_PORT = "$($Ports.Backend)"
`$env:PLASMO_PUBLIC_TABKEEP_DESKTOP_PORT = "$($Ports.Service)"
`$env:PLASMO_PUBLIC_TABKEEP_UI_PORT = "$($Ports.Desktop)"
Set-Location -LiteralPath "$($WorkingDirectory.Path)"

function Initialize-CondaTabKeep {
  `$conda = Get-Command conda -ErrorAction SilentlyContinue
  if (-not `$conda) {
    throw "conda was not found in PATH."
  }

  `$condaExe = `$conda.Source
  `$hook = & `$condaExe "shell.powershell" "hook"
  if (`$LASTEXITCODE -ne 0) {
    throw "Failed to load conda PowerShell hook."
  }

  `$hook | Out-String | Invoke-Expression
  conda activate tabkeep

  if (`$LASTEXITCODE -ne 0) {
    throw "Failed to activate conda env: tabkeep."
  }
}

function Assert-PnpmReady {
  if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    throw "pnpm was not found in PATH."
  }

  if (-not (Test-Path -LiteralPath "node_modules")) {
    throw "node_modules is missing. Please run pnpm install in this directory first."
  }
}

function Initialize-ExtensionDevEnvironment {
  `$env:CI = "true"
  `$env:NO_UPDATE_NOTIFIER = "true"
  `$env:ADBLOCK = "1"
  Write-Host "Note: Plasmo may try to check its latest version online. If you see 'Extension re-packaged', the extension build is running." -ForegroundColor Yellow
}

function Enable-PlasmoParcelHmrGuard {
  `$guardPath = "$PlasmoGuardPath".Replace("\", "/")
  if (-not (Test-Path -LiteralPath `$guardPath)) {
    throw "Plasmo HMR guard was not found: `$guardPath"
  }

  if (`$env:NODE_OPTIONS -and `$env:NODE_OPTIONS.Contains(`$guardPath)) {
    return
  }

  `$requireOption = '--require "' + `$guardPath + '"'
  if ([string]::IsNullOrWhiteSpace(`$env:NODE_OPTIONS)) {
    `$env:NODE_OPTIONS = `$requireOption
  } else {
    `$env:NODE_OPTIONS = `$requireOption + " " + `$env:NODE_OPTIONS
  }

  Write-Host "Enabled Plasmo Parcel HMR guard for this dev process." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "[$Name]" -ForegroundColor Cyan
Write-Host "Working directory: $($WorkingDirectory.Path)"
Write-Host "Temp directory: $TempDir"
Write-Host "Command: $($Command.Replace('"', '`"'))"
Write-Host ""
try {
  if ("$($Target.Id)" -eq "extension" -or "$($Target.Id)" -eq "desktop" -or "$($Target.Id)" -eq "news-reader" -or "$($Target.Id)" -eq "eval") {
    Assert-PnpmReady
  }

  if ("$($Target.Id)" -eq "extension") {
    Initialize-ExtensionDevEnvironment
    Enable-PlasmoParcelHmrGuard
  }

  $Command

  if (`$LASTEXITCODE -ne 0) {
    throw "Command exited with code: `$LASTEXITCODE"
  }
} catch {
  Write-Host ""
  Write-Host "[$Name] failed to start:" -ForegroundColor Red
  Write-Host `$_.Exception.Message -ForegroundColor Red
  Write-Host ""
}
"@

  $EncodedCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($ChildScript))

  $StartArguments = @{
    FilePath = "powershell.exe"
    ArgumentList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", $EncodedCommand)
    WorkingDirectory = $WorkingDirectory.Path
  }

  if ($Target.Hidden) {
    $LogDir = Join-Path $TempDir "dev-logs"
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
    $StartArguments.WindowStyle = "Hidden"
    $StartArguments.RedirectStandardOutput = Join-Path $LogDir "$($Target.Id).stdout.log"
    $StartArguments.RedirectStandardError = Join-Path $LogDir "$($Target.Id).stderr.log"
  } else {
    $StartArguments.ArgumentList = @("-NoExit", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", $EncodedCommand)
  }

  Start-Process @StartArguments | Out-Null

  if ($Target.Hidden) {
    Write-Output "[$Name] 已在后台隐藏启动；日志位于 $LogDir。"
  }
}

Write-Output "TabKeep dev launcher"
Write-Output "Root: $($Root.Path)"
Write-Output "Temp: $TempDir"
Write-Output ""

$StartedCount = 0

foreach ($Target in $AllTargets) {
  if (Test-TargetEnabled $Target) {
    if (!$DryRun) { Write-Output "启动 $($Target.Name)" }
    Start-TabKeepTarget $Target
    $StartedCount += 1
  }
}

if ($StartedCount -eq 0) {
  Write-Output "没有需要启动的服务。"
  exit 0
}

if (-not $DryRun) {
  Write-Output ""
  Write-Output "已启动 $StartedCount 个开发进程。桌面端与资讯阅读页共用开发服务，其他服务使用独立 PowerShell 窗口。"
}
