$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "resolve-python.ps1")
$Python = Resolve-TabKeepPython
& $Python (Join-Path $PSScriptRoot "package_edge.py")
exit $LASTEXITCODE
