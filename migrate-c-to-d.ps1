$ErrorActionPreference = 'Continue'
$log = 'D:\jarvis-agent\db\workspace-data\disk-migrate-log.txt'
$root = 'D:\jarvis-moved'

function Log([string]$message) {
  $line = "$(Get-Date -Format o) $message"
  Add-Content -LiteralPath $log -Value $line -ErrorAction SilentlyContinue
  Write-Output $line
}

New-Item -ItemType Directory -Path $root -Force | Out-Null

$pairs = @(
  @{ src = 'C:\Users\Qasim Shakeel\AppData\Local\pip\Cache'; dst = (Join-Path $root 'pip-cache') },
  @{ src = 'C:\Users\Qasim Shakeel\AppData\Local\npm-cache'; dst = (Join-Path $root 'npm-cache') },
  @{ src = 'C:\Users\Qasim Shakeel\.cache'; dst = (Join-Path $root 'dot-cache') },
  @{ src = 'C:\Users\Qasim Shakeel\.vscode\extensions'; dst = (Join-Path $root 'vscode-extensions') },
  @{ src = 'C:\Users\Qasim Shakeel\AppData\Local\Programs\Python'; dst = (Join-Path $root 'python') }
)

foreach ($p in $pairs) {
  $src = $p.src
  $dst = $p.dst
  if (-not (Test-Path -LiteralPath $src)) { Log "SKIP missing $src"; continue }
  $item = Get-Item -LiteralPath $src -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Log "SKIP already-junction $src"; continue }

  Log "START $src -> $dst"
  New-Item -ItemType Directory -Path $dst -Force | Out-Null
  & robocopy $src $dst /E /MOVE /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
  $code = $LASTEXITCODE
  if ($code -gt 7) { Log "FAIL robocopy $src code=$code"; continue }

  if (Test-Path -LiteralPath $src) {
    Remove-Item -LiteralPath $src -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $src) { Log "FAIL source still present $src"; continue }

  New-Item -ItemType Junction -Path $src -Target $dst -Force | Out-Null
  Log "OK junction $src -> $dst"
}

Log 'DONE'
