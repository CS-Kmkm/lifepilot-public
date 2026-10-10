#Requires -Version 7
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$BackupDirectory,
  [Parameter(Mandatory)][string]$Destination,
  [string]$AgeExe
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath (Join-Path $BackupDirectory 'manifest.json'))) { throw 'Select a completed backup with manifest.json.' }
if (Test-Path -LiteralPath (Join-Path $BackupDirectory 'FAILED')) { throw 'Do not recover an incomplete backup.' }
if (Test-Path -LiteralPath $Destination) { throw 'Recovery destination must be a new directory.' }
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
if (-not $AgeExe) { $AgeExe = Join-Path $repo '.data\backup-tools\age\age.exe' }
$secret = Read-Host 'Backup recovery key from password manager' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
  $identity = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  $sealed = $identity | & $AgeExe --decrypt --identity - (Join-Path $BackupDirectory 'manifest.json.age')
  if ($LASTEXITCODE -ne 0) { throw 'Could not authenticate the backup manifest.' }
  $manifest = ($sealed -join "`n") | ConvertFrom-Json
  if ($manifest.version -ne 1 -or $manifest.files.Count -ne 2) { throw 'Unsupported manifest.' }
  foreach ($name in @('lifepilot.json.age','database.dump.age')) {
    $entry = @($manifest.files | Where-Object name -eq $name)
    if ($entry.Count -ne 1 -or $entry[0].sha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid manifest file entry.' }
    if ((Get-FileHash -LiteralPath (Join-Path $BackupDirectory $name) -Algorithm SHA256).Hash -ne $entry[0].sha256) { throw 'Encrypted file hash mismatch; no recovery files were created.' }
  }
  New-Item -ItemType Directory -Path $Destination | Out-Null
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($principalSid in @($sid,'S-1-5-18')) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($principalSid),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  }
  Set-Acl -LiteralPath $Destination -AclObject $acl
  foreach ($name in @('lifepilot.json','database.dump')) {
    $identity | & $AgeExe --decrypt --identity - --output (Join-Path $Destination $name) (Join-Path $BackupDirectory ($name + '.age'))
    if ($LASTEXITCODE -ne 0) { throw 'Decryption failed. Do not use the incomplete recovery files.' }
  }
  Write-Host 'Recovery files created. This command does not restore or change any database.'
} finally {
  $identity = $null
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
