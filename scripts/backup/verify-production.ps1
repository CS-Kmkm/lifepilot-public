#Requires -Version 7
[CmdletBinding()]
param([string]$Root = 'C:\LifePilotBackups')
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$temporary = Join-Path $repo ('.data\backup-verification-' + [guid]::NewGuid().ToString('N'))
$pointer = [IntPtr]::Zero
$exitCode = 1
try {
  $config = Get-Content -LiteralPath (Join-Path $Root 'config\config.json') -Raw | ConvertFrom-Json
  $success = Get-Content -LiteralPath (Join-Path $Root 'last-success.json') -Raw | ConvertFrom-Json
  $secret = Import-Clixml -LiteralPath (Join-Path $Root 'config\secrets.xml')
  New-Item -ItemType Directory -Path $temporary | Out-Null
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($principalSid in @($sid,'S-1-5-18')) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($principalSid),'FullControl','ContainerInherit,ObjectInherit','None','Allow')) }
  Set-Acl -LiteralPath $temporary -AclObject $acl
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret.Identity)
  $env:LIFEPILOT_BACKUP_IDENTITY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  $env:LIFEPILOT_VERIFY_BACKUP = $success.result.directory
  $env:LIFEPILOT_VERIFY_DIRECTORY = $temporary
  Push-Location $repo
  try { & $config.nodeExe (Join-Path $PSScriptRoot 'check-backup.mjs'); $exitCode = $LASTEXITCODE } finally { Pop-Location }
} finally {
  Remove-Item Env:LIFEPILOT_BACKUP_IDENTITY,Env:LIFEPILOT_VERIFY_BACKUP,Env:LIFEPILOT_VERIFY_DIRECTORY -ErrorAction SilentlyContinue
  if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  if (Test-Path -LiteralPath $temporary) {
    # Stop only this new local cluster before removing temporary plaintext.
    $data = Join-Path $temporary 'pgdata'
    if (Test-Path (Join-Path $data 'postmaster.pid')) {
      & (Join-Path $repo '.data\backup-tools\pgsql\bin\pg_ctl.exe') -D $data -w stop -m fast *> $null
      if ($LASTEXITCODE -ne 0) { throw 'Could not stop the isolated cluster; temporary data retained with restricted access.' }
    }
    $resolved = [IO.Path]::GetFullPath($temporary)
    $expectedParent = [IO.Path]::GetFullPath((Join-Path $repo '.data'))
    if ([IO.Path]::GetDirectoryName($resolved) -ne $expectedParent -or [IO.Path]::GetFileName($resolved) -notmatch '^backup-verification-[a-f0-9]{32}$' -or ((Get-Item $resolved -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe temporary cleanup path.' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}
exit $exitCode
