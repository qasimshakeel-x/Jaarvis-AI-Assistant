param(
  [Parameter(Mandatory = $true)][string]$TextB64,
  [Parameter(Mandatory = $true)][string]$OutB64
)

# Windows SAPI voice -> WAV. No key, no download, no network.
# Text and path arrive as base64 so quotes/Urdu text cannot break the command.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech

$text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($TextB64))
$out = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($OutB64))
$folder = Split-Path -Parent $out
if (-not (Test-Path -LiteralPath $folder)) {
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
}

$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  # David is a local male SAPI voice and is present on this machine. Prefer a
  # deeper male voice if the user installed one; never pick the female default.
  $wanted = @(
    'Microsoft George Desktop', 'Microsoft Mark Desktop',
    'Microsoft Daniel Desktop', 'Microsoft David Desktop',
    'George', 'Mark', 'Daniel', 'David'
  )
  $installed = @($voice.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name })
  foreach ($name in $wanted) {
    if ($installed -contains $name) { $voice.SelectVoice($name); break }
  }

  # Measured, unhurried delivery — in character and easier to understand.
  $voice.Rate = -2
  $voice.Volume = 100
  $voice.SetOutputToWaveFile($out)
  $voice.Speak($text)
}
finally {
  $voice.Dispose()
}
