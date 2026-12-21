function Find-VcVars64 {
  foreach ($candidate in @($env:TABKEEP_VCVARS64, $env:VCVARS64)) {
    if (-not [string]::IsNullOrWhiteSpace($candidate) -and (Test-Path -LiteralPath $candidate)) {
      return (Resolve-Path -LiteralPath $candidate).Path
    }
  }

  $vswhere = "C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe"
  if (Test-Path -LiteralPath $vswhere) {
    try {
      $found = & $vswhere `
        -latest `
        -products * `
        -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
        -find "VC\Auxiliary\Build\vcvars64.bat" |
        Select-Object -First 1
    } catch {
      $found = $null
    }

    if ($found -and (Test-Path -LiteralPath $found)) {
      return (Resolve-Path -LiteralPath $found).Path
    }
  }

  $knownPaths = @(
    "D:\vs\VC\Auxiliary\Build\vcvars64.bat",
    "E:\vs2026\VC\Auxiliary\Build\vcvars64.bat",
    "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat",
    "C:\Program Files\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat",
    "C:\Program Files\Microsoft Visual Studio\2022\Professional\VC\Auxiliary\Build\vcvars64.bat",
    "C:\Program Files\Microsoft Visual Studio\2022\Enterprise\VC\Auxiliary\Build\vcvars64.bat"
  )

  foreach ($path in $knownPaths) {
    if (Test-Path -LiteralPath $path) {
      Write-Warning "MSVC fallback path selected without installer verification. Check redistribution rights before publication."
      return (Resolve-Path -LiteralPath $path).Path
    }
  }

  return $null
}
