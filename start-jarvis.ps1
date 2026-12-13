# JARVIS launcher — local voice UI + Python assistant backend.
# Provider keys and backend settings are loaded by backend\bridge\python_server.py
# from backend\.env. The old keys.ps1 is retained as a local backup.
#
# Workspace and file access are on D: only (C: is avoided except Windows temp).

$root      = 'D:\jarvis-agent'
$frontend  = Join-Path $root 'frontend'
$backend   = Join-Path $root 'backend'
$dbDir     = Join-Path $root 'db'
$workspace = Join-Path $dbDir 'workspace-data'
$dbPath    = Join-Path $dbDir 'assistant-memory.sqlite3'
$toolsBin  = Join-Path $backend 'tools\ffmpeg\bin'
$logDir    = Join-Path $env:TEMP 'jarvis'

New-Item -ItemType Directory -Force -Path $workspace, $dbDir, $logDir | Out-Null

# --- bridge settings -------------------------------------------------------
$env:JARVIS_ALLOW_WRITES = '1'
$env:JARVIS_WORKSPACE    = $workspace
$env:JARVIS_DB_PATH      = $dbPath
$env:JARVIS_BRIDGE_HOST  = '127.0.0.1'
# CDP is exposed only to the local UI origin.
$env:JARVIS_ALLOWED_ORIGIN = 'http://localhost:5173'

# Prefer the installed stable Python runtime; fall back to the active PATH.
$python312 = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe'
if (Test-Path $python312) {
    $python = $python312
} else {
    $pythonCommand = Get-Command python -ErrorAction SilentlyContinue
    if (-not $pythonCommand) { throw 'Python 3.12 or newer is required for the JARVIS backend.' }
    $python = $pythonCommand.Source
}
$pythonVersion = & $python -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')"
$pythonParts = $pythonVersion.Split('.')
if ([int]$pythonParts[0] -lt 3 -or ([int]$pythonParts[0] -eq 3 -and [int]$pythonParts[1] -lt 12)) {
    throw "Python 3.12 or newer is required; found $pythonVersion."
}

# --- voice + machine access -------------------------------------------------
# Free Microsoft neural voice: deep British male, close to the JARVIS character.
# Falls back to Windows SAPI automatically when there is no internet.
# Free Microsoft neural voice (Ryan, British male); SAPI only when offline.
$env:JARVIS_TTS_ENGINE   = 'edge'
$env:JARVIS_EN_VOICE     = 'en-GB-RyanNeural'
$env:JARVIS_UR_VOICE     = 'ur-IN-SalmanNeural'
# Full access to every drive, app, file and the desktop. Windows/system files
# and destructive actions still ask the user in the HUD before running.
$env:JARVIS_ALLOW_FULL_OS = '1'

# Free media tools on PATH for the agent's shell.
if (Test-Path $toolsBin) { $env:PATH = "$toolsBin;$env:PATH" }
$pyScripts = @(
    (Join-Path $env:APPDATA 'Python\Python315\Scripts'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\Scripts')
)
foreach ($dir in $pyScripts) { if (Test-Path $dir) { $env:PATH = "$dir;$env:PATH" } }

# --- stop only an old JARVIS bridge on 8787 --------------------------------
Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($_.OwningProcess)" -ErrorAction SilentlyContinue
        if ($process.CommandLine -match 'free-server\.mjs|python_server') {
            Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
Start-Sleep -Seconds 1

# --- start brain -----------------------------------------------------------
$brain = Start-Process -FilePath $python -ArgumentList @('-m', 'bridge.python_server') `
    -WorkingDirectory $backend `
    -RedirectStandardOutput (Join-Path $logDir 'jarvis-bridge.out.log') `
    -RedirectStandardError  (Join-Path $logDir 'jarvis-bridge.err.log') `
    -WindowStyle Hidden -PassThru

# --- wait until the brain actually answers --------------------------------
# Chrome used to open at once, so a bridge that had failed to start looked
# identical to one that was still booting: a UI that never connects and no
# message anywhere. Wait for /health and, on failure, show the reason.
$bridgeOk = $false
for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 600
    if (-not $bridgeOk) {
        try {
            $probe = Invoke-WebRequest -Uri 'http://127.0.0.1:8787/health' -UseBasicParsing -TimeoutSec 2
            if ($probe.StatusCode -eq 200) { $bridgeOk = $true; break }
        } catch { }
    }
    if ($brain.HasExited) { break }
}
if (-not $bridgeOk) {
    Write-Output "Bridge did not start. Log: $(Join-Path $logDir 'jarvis-bridge.err.log')"
    $errLog = Join-Path $logDir 'jarvis-bridge.err.log'
    if (Test-Path -LiteralPath $errLog) { Get-Content -LiteralPath $errLog -Tail 20 }
    $outLog = Join-Path $logDir 'jarvis-bridge.out.log'
    if (Test-Path -LiteralPath $outLog) { Get-Content -LiteralPath $outLog -Tail 20 }
    exit 1
}
Write-Output 'Bridge health OK.'

# --- start face if not already up -----------------------------------------
$faceUp = Get-NetTCPConnection -LocalPort 5173 -State Listen -ErrorAction SilentlyContinue
if (-not $faceUp) {
    Start-Process -FilePath 'node' -ArgumentList 'node_modules/vite/bin/vite.js' `
        -WorkingDirectory $frontend `
        -RedirectStandardOutput (Join-Path $logDir 'jarvis-dev.out.log') `
        -RedirectStandardError  (Join-Path $logDir 'jarvis-dev.err.log') `
        -WindowStyle Hidden -PassThru | Out-Null
}

# --- start face: hands-free, zero clicks -----------------------------------
# Chrome must be relaunched with these flags — starting a second instance with
# an existing Chrome running only opens a tab in the old process, ignoring them.
#   --use-fake-ui-for-media-stream : auto-accept the mic permission prompt
#   --autoplay-policy=no-user-gesture-required : audio/TTS without a click
# Stop only our own CDP Chrome — never unrelated browser windows.
$profile = Join-Path $workspace 'chrome-profile'
$oldCdp = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*remote-debugging-port=9222*" }
foreach ($p in $oldCdp) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
if ($oldCdp) { Start-Sleep -Seconds 1 }
Start-Process 'C:\Program Files\Google\Chrome\Application\chrome.exe' -ArgumentList @(
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--no-default-browser-check',
    # Keep the hidden JARVIS tab (and controlled browser tabs) alive. Without
    # these Chrome backgrounds the UI tab after the first external tab opens,
    # its wake loop stalls, and CDP evaluate on a throttled player times out.
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
    # Chrome DevTools Protocol — lets the bridge control tabs, clicks and typing.
    # Chrome 136+ requires a non-default user-data-dir for remote debugging.
    '--remote-debugging-port=9222',
    "--remote-allow-origins=$($env:JARVIS_ALLOWED_ORIGIN)",
    "--user-data-dir=$profile",
    'http://localhost:5173'
) -ErrorAction SilentlyContinue

Write-Output "JARVIS brain PID=$($brain.Id)"
Write-Output "Backend=Python ($pythonVersion)"
Write-Output "Workspace=$workspace"
Write-Output "Database=$dbPath"
Write-Output "FileScope=all drives (Windows/system files need approval)"
Write-Output "Writes=ENABLED (agent can run shell/edit files; it should ask before acting)"
Write-Output "Voice=$env:JARVIS_EN_VOICE (free Edge neural) / $env:JARVIS_UR_VOICE (Urdu)"
Write-Output "CDP=http://127.0.0.1:9222 (browser control enabled)"
Write-Output "FullOS=enabled (Windows/system files need on-screen approval)"
