# Completes the C: -> D: moves that were blocked by locked/running files.
# Runs once at next logon via HKCU RunOnce. Safe to re-run manually.
$ErrorActionPreference = 'Continue'
$log = 'D:\jarvis-agent\db\workspace-data\disk-migrate-log.txt'
$root = 'D:\jarvis-moved'

function Log([string]$message) {
  $line = "$(Get-Date -Format o) $message"
  Add-Content -LiteralPath $log -Value $line -ErrorAction SilentlyContinue
  Write-Output $line
}

$pairs = @(
  @{ src = 'C:\Users\Qasim Shakeel\.cache'; dst = (Join-Path $root 'dot-cache') },
  @{ src = 'C:\Users\Qasim Shakeel\AppData\Roaming\npm'; dst = (Join-Path $root 'npm-global') },
  @{ src = 'C:\Users\Qasim Shakeel\AppData\Local\Programs\Microsoft VS Code'; dst = (Join-Path $root 'vscode') }
)

foreach ($p in $pairs) {
  $src = $p.src
  $dst = $p.dst
  if (-not (Test-Path -LiteralPath $src)) { Log "SKIP missing $src"; continue }

  $item = Get-Item -LiteralPath $src -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Log "SKIP already-junction $src"; continue }

  # Never relocate a running application's own folder.
  if ($src -match 'Microsoft VS Code' -and (Get-Process -Name Code -ErrorAction SilentlyContinue)) {
    Log "DEFER vscode (Code is running) $src"; continue
  }

  $copied = (Get-ChildItem -LiteralPath $dst -Recurse -File -ErrorAction SilentlyContinue | Measure-Object).Count
  if ($copied -eq 0) { Log "SKIP empty destination $dst"; continue }

  Log "FINALIZE $src -> $dst (D copy has $copied files)"
  & robocopy $src $dst /E /MOVE /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
  $code = $LASTEXITCODE
  if ($code -gt 7) { Log "FAIL robocopy $src code=$code"; continue }

  if (Test-Path -LiteralPath $src) { Remove-Item -LiteralPath $src -Recurse -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $src) { Log "DEFER locked files remain in $src"; continue }

  New-Item -ItemType Junction -Path $src -Target $dst -Force | Out-Null
  Log "OK junction $src -> $dst"
}

Log 'FINALIZE-DONE'
