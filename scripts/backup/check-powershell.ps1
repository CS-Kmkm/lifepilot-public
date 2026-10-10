#Requires -Version 7
# Synthetic-only checks: never reads production config or credentials.
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$root = Join-Path $repo ('.ai\test-results\backup-powershell-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$age = Join-Path $repo '.data\backup-tools\age\age.exe'
$keygen = Join-Path $repo '.data\backup-tools\age\age-keygen.exe'
$key = (& $keygen 2>$null | Where-Object { $_ -like 'AGE-SECRET-KEY-*' })
if ($LASTEXITCODE -ne 0) { throw 'Synthetic key generation failed.' }
$recipient = $key | & $keygen -y
$backup = Join-Path $root 'backup'
New-Item -ItemType Directory -Path $backup | Out-Null
$entries = foreach ($name in @('lifepilot.json','database.dump')) {
  'synthetic-content' | & $age -r $recipient -o (Join-Path $backup ($name + '.age'))
  if ($LASTEXITCODE -ne 0) { throw 'Synthetic encryption failed.' }
  @{ name=($name + '.age'); sha256=(Get-FileHash (Join-Path $backup ($name + '.age'))).Hash.ToLowerInvariant() }
}
$manifest = @{ version=1; files=@($entries) } | ConvertTo-Json -Depth 5
$manifest | Set-Content (Join-Path $backup 'manifest.json')
$manifest | & $age -r $recipient -o (Join-Path $backup 'manifest.json.age')
if ($LASTEXITCODE -ne 0) { throw 'Synthetic manifest encryption failed.' }
$global:backupCheckAnswer = $key
function Read-Host { param($Prompt,[switch]$AsSecureString) ConvertTo-SecureString $global:backupCheckAnswer -AsPlainText -Force }
$recovery = Join-Path $root 'recovered'
& (Join-Path $PSScriptRoot 'recover-files.ps1') -BackupDirectory $backup -Destination $recovery
foreach ($name in @('lifepilot.json','database.dump')) {
  if ((Get-Content (Join-Path $recovery $name) -Raw).Trim() -ne 'synthetic-content') { throw 'Recovered content mismatch.' }
}
$global:backupCheckAge = $age
function Invoke-FailingAge {
  $input | & $global:backupCheckAge @args
  if ($args[-1] -like '*database.dump.age') { $global:LASTEXITCODE = 1 }
}
$partialDestination = Join-Path $root 'partial-must-not-exist'
$rejected = $false
try { & (Join-Path $PSScriptRoot 'recover-files.ps1') -BackupDirectory $backup -Destination $partialDestination -AgeExe Invoke-FailingAge } catch { $rejected = $true }
if (-not $rejected -or (Test-Path $partialDestination) -or @(Get-ChildItem $root -Force -Filter '.lifepilot-recovery-*').Count) { throw 'Failed second decryption left plaintext outputs.' }
Add-Content (Join-Path $backup 'database.dump.age') 'tamper'
$rejectedDestination = Join-Path $root 'must-not-exist'
$rejected = $false
try { & (Join-Path $PSScriptRoot 'recover-files.ps1') -BackupDirectory $backup -Destination $rejectedDestination } catch { $rejected = $true }
if (-not $rejected -or (Test-Path $rejectedDestination)) { throw 'Corrupt backup was not refused before output.' }
$config = Join-Path $root 'config'
New-Item -ItemType Directory -Path $config | Out-Null
@{ Identity=(ConvertTo-SecureString $key -AsPlainText -Force); Password=(ConvertTo-SecureString 'old-synthetic-password' -AsPlainText -Force) } | Export-Clixml (Join-Path $config 'secrets.xml')
$global:backupCheckAnswer = 'new-synthetic-password'
& (Join-Path $PSScriptRoot 'update-password.ps1') -Root $root
$updated = Import-Clixml (Join-Path $config 'secrets.xml')
if ([Net.NetworkCredential]::new('', $updated.Identity).Password -ne $key) { throw 'Recovery key was changed.' }
if ([Net.NetworkCredential]::new('', $updated.Password).Password -ne $global:backupCheckAnswer) { throw 'DB password was not updated.' }
. (Join-Path $PSScriptRoot 'clipboard.ps1')
$global:backupCheckClipboard = ''
function Set-Clipboard { param($Value) $global:backupCheckClipboard = $Value }
function Get-Clipboard { param([switch]$Raw) $global:backupCheckClipboard }
function Read-Host { param($Prompt,[switch]$AsSecureString) 'CANCEL' }
$rejected = $false
try { Save-RecoveryKey -Identity 'synthetic-key' } catch { $rejected = $true }
if (-not $rejected -or $global:backupCheckClipboard) { throw 'Canceled setup retained clipboard key.' }
function Read-Host { throw 'synthetic input exception' }
try { Save-RecoveryKey -Identity 'synthetic-key' } catch { }
if ($global:backupCheckClipboard) { throw 'Setup exception retained clipboard key.' }
function Read-Host { $global:backupCheckClipboard = 'different-user-copy'; 'SAVED' }
Save-RecoveryKey -Identity 'synthetic-key'
if ($global:backupCheckClipboard -ne 'different-user-copy') { throw 'Another clipboard value was erased.' }

Write-Host 'PASS: authenticated recovery, partial plaintext cleanup, clipboard cleanup and DPAPI updates.'
