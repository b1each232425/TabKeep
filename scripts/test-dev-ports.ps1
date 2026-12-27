$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "dev-ports.ps1")

# 已有开发服务也可以作为占位，不关闭它们。
$Listeners = @()
try {
  foreach ($Port in @(38471,38472,38474,38475,38477)) {
    if (Test-TabKeepDevPort $Port $true) {
      $Listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
      $Listener.Start()
      $Listeners += $Listener
    }
  }
  $Ports = Get-TabKeepDevPorts $true $true $true $true
  if (($Ports.Values | Sort-Object -Unique).Count -ne 4) { throw "Duplicate ports" }
  foreach ($Port in $Ports.Values) {
    if ($Port -lt 38478 -or !(Test-TabKeepDevPort $Port $false)) { throw "Invalid port $Port" }
  }
  $Preview = & (Join-Path $PSScriptRoot "dev.ps1") -DryRun -NoExtension | Out-String
  $BackendCommand = if ($env:OS -eq "Windows_NT") {
    "python -m dev_server --port $($Ports.Backend)"
  } else {
    "python -m uvicorn dev_app:app --host 127.0.0.1 --port $($Ports.Backend) --reload --no-access-log"
  }
  foreach ($Expected in @("tauri-dev-$($Ports.Desktop).json", $BackendCommand, "TabKeep :$($Ports.Service)", "/news-reader/")) {
    if (!$Preview.Contains($Expected)) { throw "Missing $Expected" }
  }
  if ($Preview -match "pnpm dev:news-reader|eval.html") { throw "Unexpected standalone UI" }
  $Single = Get-TabKeepDevPorts $false $true $false $false
  if ($Single.Desktop -ne 38474 -or $Single.Eval -ne 38475) { throw "Inactive target changed" }
} finally {
  foreach ($Listener in $Listeners) { $Listener.Stop() }
}

# 独立验证空闲、保留和耗尽三种条件。
& {
  function Test-TabKeepDevPort { return $true }
  $Free = Get-TabKeepDevPorts $true $true $true $true
  if ($Free.Desktop -ne 38474 -or $Free.Backend -ne 38471 -or $Free.Service -ne 38472 -or $Free.Eval -ne 38475) { throw "Default ports changed" }
}
& {
  function Test-TabKeepDevPort { return $false }
  try { Get-TabKeepDevPorts $true $true $true $true; throw "Expected failure" }
  catch { if ($_.Exception.Message -notlike "No free TabKeep*") { throw } }
}
Write-Output "PASS dev ports"
