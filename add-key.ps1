# JARVIS — API key ko private app .env me add karne ka helper.
#
# Chalayein:
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\jarvis-agent\add-key.ps1 groq
#   phir key paste karein (screen par nahi dikhegi).
#
# Status dekhne ke liye:
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\jarvis-agent\add-key.ps1 status

param([string]$Provider = 'status')

$envFile = 'D:\jarvis-agent\backend\.env'
$exampleFile = 'D:\jarvis-agent\backend\.env.example'
if (-not (Test-Path -LiteralPath $envFile)) {
    if (-not (Test-Path -LiteralPath $exampleFile)) { throw '.env.example nahi mila.' }
    Copy-Item -LiteralPath $exampleFile -Destination $envFile
}

$providers = @(
    'gemini', 'sensenova', 'groq', 'zai', 'openrouter', 'cloudflare',
    'sambanova', 'novita', 'mistral', 'cohere', 'siliconflow', 'cerebras',
    'hf', 'ollama', 'lmstudio', 'custom'
)
$content = [System.IO.File]::ReadAllText($envFile)

if ($Provider -eq 'status') {
    foreach ($name in $providers) {
        $keyName = "JARVIS_KEY_$($name.ToUpperInvariant())"
        $line = [regex]::Match($content, "(?m)^[ \t]*$([regex]::Escape($keyName))[ \t]*=[ \t]*(.*)$")
        $value = if ($line.Success) { $line.Groups[1].Value.Trim().Trim('"').Trim("'") } else { '' }
        $state = if (-not $value) { 'empty' } elseif ($value -like 'PASTE_*') { 'placeholder' } else { 'configured' }
        "{0,-12} {1}" -f $name, $state
    }
    exit 0
}

$name = $Provider.ToLowerInvariant()
if ($providers -notcontains $name) {
    throw "Unknown provider '$Provider'. Valid: $($providers -join ', ')"
}

# Windows PowerShell 5.1 has no -MaskInput on Read-Host (that arrived in
# PowerShell 7), so the secure prompt below is the version that works on both.
$secureKey = Read-Host "$name key paste karein (chhupa rahega)" -AsSecureString
$keyPointer = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try {
    $key = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($keyPointer)
} finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($keyPointer)
}
if ([string]::IsNullOrWhiteSpace($key)) { throw "Koi key nahi mili." }

$keyName = "JARVIS_KEY_$($name.ToUpperInvariant())"
$quotedKey = ConvertTo-Json -InputObject $key -Compress
$pattern = "(?m)^([ \t]*$([regex]::Escape($keyName))[ \t]*=[ \t]*).*$"
if ([regex]::IsMatch($content, $pattern)) {
    $content = [regex]::Replace($content, $pattern, { param($m) $m.Groups[1].Value + $quotedKey })
} else {
    $content = $content.TrimEnd() + "`r`n$keyName=$quotedKey`r`n"
}
[System.IO.File]::WriteAllText($envFile, $content, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "$name key .env me save ho gayi; value display nahi ki."
Write-Host 'JARVIS restart karne ke baad key use hogi.'
