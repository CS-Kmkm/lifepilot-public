# #182: stores the PC worker's secrets (LifePilot URL, PC worker token, Vercel bypass secret) in one file encrypted with
# DPAPI for the current Windows user, and creates the worker's own CODEX_HOME. Run it in an interactive PowerShell 7:
#   pwsh -File scripts/ai-worker/setup.ps1
# Nothing is written to the repository or the environment. Running it again replaces the stored secrets.
$ErrorActionPreference = 'Stop'
$workerHome = Join-Path $env:LOCALAPPDATA 'lifepilot-worker'
$codexHome = Join-Path $workerHome 'codex-home'
New-Item -ItemType Directory -Force -Path $codexHome | Out-Null

$url = Read-Host 'LifePilot URL (https://...)'
$uri = [uri]$url
if (-not ($uri.Scheme -eq 'https' -or ($uri.Scheme -eq 'http' -and $uri.Host -in @('127.0.0.1', 'localhost')))) { throw 'The LifePilot URL must be https (or http on this PC).' }
$token = Read-Host 'PC worker token (shown once in Settings)' -AsSecureString
$bypass = Read-Host 'Vercel bypass secret for the PC (empty when none)' -AsSecureString
$plain = { param($s) [Net.NetworkCredential]::new('', $s).Password }
$value = [ordered]@{ url = $uri.GetLeftPart([UriPartial]::Authority); token = (& $plain $token); bypass = (& $plain $bypass) }
if (-not $value.token.StartsWith('lpw_')) { throw 'This is not a PC worker token (it starts with lpw_).' }
$json = $value | ConvertTo-Json -Compress
ConvertTo-SecureString -String $json -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -LiteralPath (Join-Path $workerHome 'secrets.dat') -Encoding ascii
Remove-Variable json, value, token, bypass

Write-Host "Stored, encrypted for $env:USERNAME on this PC: $(Join-Path $workerHome 'secrets.dat')"
Write-Host 'Sign in Codex once for the worker (the owner''s usual ~/.codex is not used):'
Write-Host "  `$env:CODEX_HOME='$codexHome'; codex login --device-auth -c cli_auth_credentials_store=`"keyring`""
