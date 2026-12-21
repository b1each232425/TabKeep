# 从仓库根目录运行 .\scripts\test-history-sessions.ps1。默认只使用合成数据。
param([switch]$RealHistory, [switch]$Build)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$python = Join-Path $env:USERPROFILE '.conda\envs\tabkeep\python.exe'
if (-not (Test-Path -LiteralPath $python)) { $python = 'python' }
$oldPath = $env:PYTHONPATH
$oldBrowser = $env:CHROMIUM_PATH
$oldOutput = $env:TABKEEP_UI_SCREENSHOTS
Push-Location $root
try {
    if ($Build -or -not (Test-Path -LiteralPath 'desktop\dist\index.html')) {
        & pnpm --dir desktop build
        if ($LASTEXITCODE) { throw '桌面构建失败' }
    }
    $env:PYTHONPATH = "$root\backend;$root\backend\tests"
    & $python -m unittest test_history_recall test_history_sessions test_session_topics test_activity_stats
    if ($LASTEXITCODE) { throw '后端测试失败' }
    if (-not $env:CHROMIUM_PATH) {
        $shell = Get-ChildItem -Path "$env:LOCALAPPDATA\ms-playwright\chromium_headless_shell-*\chrome-headless-shell-win64\chrome-headless-shell.exe" -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($shell) { $env:CHROMIUM_PATH = $shell.FullName }
    }
    if (-not $env:TABKEEP_UI_SCREENSHOTS) {
        $env:TABKEEP_UI_SCREENSHOTS = Join-Path $root 'tmp\session-screenshots'
    }
    & $python scripts/test_history_sessions_ui.py
    if ($LASTEXITCODE) { throw '会话界面测试失败' }
    Write-Output "示例截图保存在 $env:TABKEEP_UI_SCREENSHOTS"
    if ($RealHistory) {
        & $python scripts/check_history_sessions.py
        if ($LASTEXITCODE) { throw '历史副本复核失败' }
    }
} finally {
    $env:PYTHONPATH = $oldPath
    $env:CHROMIUM_PATH = $oldBrowser
    $env:TABKEEP_UI_SCREENSHOTS = $oldOutput
    Pop-Location
}
