# Run on a disposable Windows VM or in Windows Sandbox with two release artifacts.
param(
  [Parameter(Mandatory)] [string] $PreviousInstaller,
  [Parameter(Mandatory)] [string] $NewInstaller
)
$ErrorActionPreference = "Stop"
function Get-InstallerVersion([string] $Path) {
  $file = Get-Item -LiteralPath $Path
  if ($file.Name -notmatch '^TabKeep_(\d+\.\d+\.\d+)_x64-setup\.exe$') {
    throw "Expected a versioned TabKeep installer."
  }
  return [version] $Matches[1]
}
$previous = Get-InstallerVersion $PreviousInstaller
$next = Get-InstallerVersion $NewInstaller
if ($next -le $previous) { throw "New installer must be newer." }
$profileRoot = Join-Path $env:LOCALAPPDATA "com.tabkeep.desktop"
if ((Test-Path -LiteralPath $profileRoot) -or
    (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA "TabKeep")) -or
    (Get-Process -Name "tabkeep-desktop","tabkeep-backend" -ErrorAction SilentlyContinue)) {
  throw "Use a clean Windows VM. Existing installation or profile detected."
}
foreach ($base in @("HKCU:\Software", "HKLM:\Software", "HKLM:\Software\WOW6432Node")) {
  if (Get-ItemProperty "$base\Microsoft\Windows\CurrentVersion\Uninstall\*" -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -eq "TabKeep" }) {
    throw "TabKeep is already installed. Refusing to replace it."
  }
}
$fixture = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("tabkeep-upgrade-" + [guid]::NewGuid()))
Set-Content -LiteralPath (Join-Path $fixture.FullName "config.json") -Value '{}' -Encoding utf8NoBOM
$accept = Join-Path $PSScriptRoot "accept-windows-install.ps1"
& $accept -InstallerPath $PreviousInstaller -LegacyDataDir $fixture.FullName
$data = Join-Path $profileRoot "backend\data"
$marker = Join-Path $data "upgrade-acceptance.txt"
$id = [guid]::NewGuid().ToString()
Set-Content -LiteralPath $marker -Value $id
$before = (Get-FileHash -LiteralPath (Join-Path $data "config.json")).Hash
& $accept -InstallerPath $NewInstaller -LegacyDataDir $fixture.FullName -AllowExistingData
$state = Get-Content -LiteralPath (Join-Path $data "data-version.json") -Raw | ConvertFrom-Json
if ($state.app -ne $next.ToString() -or (Get-Content -LiteralPath $marker) -ne $id) {
  throw "Installed version or retained marker does not match."
}
$copies = @(Get-ChildItem -Path (Join-Path $profileRoot "backend\upgrades\*\data\upgrade-acceptance.txt") -File |
  Where-Object { (Get-Content -LiteralPath $_.FullName) -eq $id })
if ($copies.Count -ne 1 -or (Get-FileHash -LiteralPath (Join-Path $copies[0].DirectoryName "config.json")).Hash -ne $before) {
  throw "Pre-upgrade snapshot missing or changed."
}
Write-Host "Overlay $previous -> $next passed. Discard the test VM after inspection."
