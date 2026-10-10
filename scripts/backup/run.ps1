#Requires -Version 7
[CmdletBinding()]
param([string]$Root = 'C:\LifePilotBackups', [switch]$IfDue)
$ErrorActionPreference = 'Stop'
$dbPointer = [IntPtr]::Zero; $keyPointer = [IntPtr]::Zero
$runExit = 1
try {
  if ($IfDue) {
    $now = Get-Date
    $due = $now.Date.AddDays(-[int]$now.DayOfWeek).AddHours(20)
    if ($now -lt $due) { $due = $due.AddDays(-7) }
    $successPath = Join-Path $Root 'last-success.json'
    if (Test-Path -LiteralPath $successPath) {
      $success = Get-Content -LiteralPath $successPath -Raw | ConvertFrom-Json
      if ([DateTimeOffset]::Parse($success.at).UtcDateTime -ge $due.ToUniversalTime()) { exit 0 }
    }
  }
  @{ at=[DateTime]::UtcNow.ToString('o'); status='running' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Root 'last-run.json') -Encoding utf8
  $configPath = Join-Path $Root 'config\config.json'
  $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
  $secret = Import-Clixml -LiteralPath (Join-Path $Root 'config\secrets.xml')
  $dbPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret.Password)
  $keyPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret.Identity)
  $env:LIFEPILOT_BACKUP_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($dbPointer)
  $env:LIFEPILOT_BACKUP_IDENTITY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($keyPointer)
  $runOutput = & $config.nodeExe (Join-Path $PSScriptRoot 'backup.mjs') $configPath
  $runExit = $LASTEXITCODE
  if ($runExit -ne 0) { throw 'Backup worker failed.' }
  $record = @{ at=[DateTime]::UtcNow.ToString('o'); status='success'; exitCode=0; result=($runOutput | ConvertFrom-Json) }
  $record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $Root 'last-success.json') -Encoding utf8
  $record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $Root 'last-run.json') -Encoding utf8
  Write-Output 'LifePilot backup succeeded.'
} catch {
  $runExit = 1
  try {
    @{ at=[DateTime]::UtcNow.ToString('o'); status='failure'; exitCode=1 } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Root 'last-run.json') -Encoding utf8
  } catch { Write-Warning 'Could not record backup failure. Check backup directory access locally.' }
  Write-Warning 'LifePilot backup failed. Check local configuration, credentials, tools and connectivity.'
} finally {
  Remove-Item Env:LIFEPILOT_BACKUP_PASSWORD,Env:LIFEPILOT_BACKUP_IDENTITY -ErrorAction SilentlyContinue
  if ($dbPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($dbPointer) }
  if ($keyPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($keyPointer) }
}
exit $runExit
