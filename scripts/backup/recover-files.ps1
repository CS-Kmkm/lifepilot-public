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
$Destination = [IO.Path]::GetFullPath($Destination)
$parent = [IO.Path]::GetDirectoryName($Destination)
if (-not (Test-Path -LiteralPath $parent -PathType Container)) { throw 'Recovery destination parent must already exist.' }
$cursor = $parent
while ($cursor) {
  if ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Recovery paths must not contain links.' }
  $cursor = [IO.Path]::GetDirectoryName($cursor)
}
$temporary = $null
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
  $temporary = Join-Path $parent ('.lifepilot-recovery-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $temporary | Out-Null
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($principalSid in @($sid,'S-1-5-18')) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($principalSid),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  }
  Set-Acl -LiteralPath $temporary -AclObject $acl
  foreach ($name in @('lifepilot.json','database.dump')) {
    $identity | & $AgeExe --decrypt --identity - --output (Join-Path $temporary $name) (Join-Path $BackupDirectory ($name + '.age'))
    if ($LASTEXITCODE -ne 0) { throw 'Decryption failed. Do not use the incomplete recovery files.' }
  }
  [IO.Directory]::Move($temporary,$Destination)
  $temporary = $null
  Write-Host 'Recovery files created. This command does not restore or change any database.'
} finally {
  $identity = $null
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  if ($temporary -and (Test-Path -LiteralPath $temporary)) {
    # Remove only this invocation's two known plaintext outputs, never backup archives.
    $resolvedTemporary = [IO.Path]::GetFullPath($temporary)
    if ([IO.Path]::GetDirectoryName($resolvedTemporary) -ne $parent -or [IO.Path]::GetFileName($resolvedTemporary) -notlike '.lifepilot-recovery-*') { throw 'Unsafe cleanup path.' }
    foreach ($name in @('lifepilot.json','database.dump')) {
      $file = Join-Path $resolvedTemporary $name
      if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
    }
    [IO.Directory]::Delete($resolvedTemporary,$false)
  }
}
