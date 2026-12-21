param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]] $Command
)

$ErrorActionPreference = "Stop"

. "$PSScriptRoot/resolve-msvc.ps1"

function Quote-CmdArg([string] $Value) {
  if ($Value -notmatch '[\s"&|<>^]') {
    return $Value
  }
  return '"' + ($Value -replace '"', '\"') + '"'
}

if (-not $Command -or $Command.Count -eq 0) {
  $Command = @("tauri", "dev")
}

$vcvars = Find-VcVars64
if (-not $vcvars) {
  Write-Error "未找到 vcvars64.bat。请安装 Visual Studio Build Tools C++ 工具链，或设置 TABKEEP_VCVARS64 指向 vcvars64.bat。"
  exit 1
}

$commandLine = ($Command | ForEach-Object { Quote-CmdArg $_ }) -join " "
Write-Host "[TabKeep] MSVC: $vcvars"
Write-Host "[TabKeep] Run: $commandLine"

$cmdLineForCmd = '"' + $vcvars + '" >nul && ' + $commandLine
& cmd.exe /d /s /c $cmdLineForCmd
exit $LASTEXITCODE
