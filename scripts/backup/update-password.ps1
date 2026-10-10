#Requires -Version 7
[CmdletBinding()]
param([string]$Root = 'C:\LifePilotBackups')
$ErrorActionPreference = 'Stop'
$secretPath = Join-Path $Root 'config\secrets.xml'
$secrets = Import-Clixml -LiteralPath $secretPath
if ($secrets.Identity -isnot [Security.SecureString]) { throw 'Existing recovery identity is missing; stop without replacing it.' }
$secrets.Password = Read-Host 'Original Supabase DB password (not URL-encoded)' -AsSecureString
$suffix = [guid]::NewGuid().ToString('N')
$newPath = Join-Path $Root ('config\secrets-' + $suffix + '.xml')
$oldPath = Join-Path $Root ('config\secrets-previous-' + $suffix + '.xml')
$secrets | Export-Clixml -LiteralPath $newPath
[IO.File]::Replace($newPath,$secretPath,$oldPath)
Write-Host 'DB password updated. Recovery identity was preserved. Run run.ps1 to verify.'
