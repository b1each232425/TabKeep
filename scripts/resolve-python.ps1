function Resolve-TabKeepPython([string] $PythonExe = "") {
  if ($PythonExe) {
    return (Resolve-Path -LiteralPath $PythonExe).Path
  }

  if ($env:TABKEEP_PYTHON) {
    return (Resolve-Path -LiteralPath $env:TABKEEP_PYTHON).Path
  }

  if ($env:CONDA_PREFIX) {
    $activePython = Join-Path $env:CONDA_PREFIX "python.exe"
    if (Test-Path -LiteralPath $activePython) {
      return $activePython
    }
  }

  $conda = Get-Command conda -ErrorAction SilentlyContinue
  if ($conda) {
    $resolved = & $conda.Source run -n tabkeep python -c "import sys; print(sys.executable)"
    if ($LASTEXITCODE -eq 0) {
      $candidate = ($resolved | Select-Object -Last 1).Trim()
      if (Test-Path -LiteralPath $candidate) {
        return (Resolve-Path -LiteralPath $candidate).Path
      }
    }
  }

  $python = Get-Command python -ErrorAction SilentlyContinue
  if ($python) {
    return $python.Source
  }

  throw "Python was not found. Activate the tabkeep Conda environment or pass -PythonExe."
}
