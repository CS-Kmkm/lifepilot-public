#Requires -Version 7
[CmdletBinding()]
param([string]$Root = 'C:\LifePilotBackups', [switch]$IfDue)
$ErrorActionPreference = 'Stop'
if ($IfDue) {
  $now = Get-Date
  $due = $now.Date.AddDays(-[int]$now.DayOfWeek).AddHours(20)
  if ($now -lt $due) { $due = $due.AddDays(-7) }
  $successPath = Join-Path $Root 'last-success.json'
  if (Test-Path -LiteralPath $successPath) {
    $success = Get-Content -LiteralPath $successPath -Raw | ConvertFrom-Json
    if ([DateTimeOffset]::Parse($success.at).UtcDateTime -ge $due.ToUniversalTime()) { return }
  }
}
$configPath = Join-Path $Root 'config\config.json'
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
$secret = Import-Clixml -LiteralPath (Join-Path $Root 'config\secrets.xml')
$dbPointer = [IntPtr]::Zero; $keyPointer = [IntPtr]::Zero
try {
  $dbPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret.Password)
  $keyPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret.Identity)
  $env:LIFEPILOT_BACKUP_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($dbPointer)
  $env:LIFEPILOT_BACKUP_IDENTITY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($keyPointer)
  $runOutput = & $config.nodeExe (Join-Path $PSScriptRoot 'backup.mjs') $configPath
  $runExit = $LASTEXITCODE
  $status = if ($runExit -eq 0) { 'success' } else { 'failure' }
  $record = @{ at = [DateTime]::UtcNow.ToString('o'); status = $status; exitCode = $runExit }
  if ($runExit -eq 0) { $record.result = $runOutput | ConvertFrom-Json }
  $record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $Root 'last-run.json') -Encoding utf8
  if ($runExit -ne 0) { exit $runExit }
  $record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $Root 'last-success.json') -Encoding utf8
  Write-Output 'LifePilot backup succeeded.'
} finally {
  Remove-Item Env:LIFEPILOT_BACKUP_PASSWORD,Env:LIFEPILOT_BACKUP_IDENTITY -ErrorAction SilentlyContinue
  if ($dbPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($dbPointer) }
  if ($keyPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($keyPointer) }
}
