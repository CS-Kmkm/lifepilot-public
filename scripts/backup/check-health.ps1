#Requires -Version 7
# Synthetic monitoring checks; no production configuration or credentials.
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$root = Join-Path $repo ('.ai\test-results\backup-health-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
. (Join-Path $PSScriptRoot 'health.ps1')
$now = [DateTimeOffset]::UtcNow
@{ at=$now.AddDays(-9).ToString('o'); status='success' } | ConvertTo-Json | Set-Content (Join-Path $root 'last-success.json')
if ((Get-BackupHealth -Root $root -Now $now) -ne 'overdue') { throw 'Missed backups not detected.' }
@{ at=$now.AddHours(-2).ToString('o'); status='failure' } | ConvertTo-Json | Set-Content (Join-Path $root 'last-run.json')
if ((Get-BackupHealth -Root $root -Now $now) -ne 'failed-or-interrupted') { throw 'Failed backup not detected.' }
$code = Invoke-BackupMonitor -Root $root -Now $now -Notifier { throw 'synthetic notification failure' }
$alert = Get-Content (Join-Path $root 'backup-alert.json') -Raw | ConvertFrom-Json
if ($code -ne 1 -or $alert.notificationDelivered) { throw 'Notification failure was hidden.' }
$code = Invoke-BackupMonitor -Root $root -Now $now -Notifier { }
if ($code -ne 1 -or -not (Get-Content (Join-Path $root 'backup-alert.json') -Raw | ConvertFrom-Json).notificationDelivered) { throw 'Alert was not delivered.' }
@{ at=$now.ToString('o'); status='running' } | ConvertTo-Json | Set-Content (Join-Path $root 'last-run.json')
if ((Get-BackupHealth -Root $root -Now $now) -ne 'retry-pending') { throw 'Active retry grace was ignored.' }
$badRoot = Join-Path $root 'not-a-directory'
'synthetic-file' | Set-Content $badRoot
if ((Invoke-BackupMonitor -Root $badRoot -Notifier { }) -ne 1) { throw 'Unwritable alert evidence was hidden.' }
& (Get-Command pwsh.exe).Source -NoProfile -File (Join-Path $PSScriptRoot 'run.ps1') -Root $root
if ($LASTEXITCODE -ne 1 -or (Get-Content (Join-Path $root 'last-run.json') -Raw | ConvertFrom-Json).status -ne 'failure') { throw 'Missing configuration was not recorded.' }
. (Join-Path $PSScriptRoot 'task-owner.ps1')
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent()
$expectedArguments = ' -File "{0}\run.ps1" -Root "{1}"' -f $PSScriptRoot,$root
$expectedExecutable = (Get-Command pwsh.exe).Source
foreach ($owner in @($currentUser.User.Value,$currentUser.Name)) {
  $task = [pscustomobject]@{ Principal=[pscustomobject]@{UserId=$owner}; Actions=@([pscustomobject]@{Execute=$expectedExecutable; Arguments=$expectedArguments}) }
  if (-not (Test-BackupTaskOwnership -Task $task -Sid $currentUser.User.Value -Executable $expectedExecutable -Arguments $expectedArguments)) { throw 'Equivalent task owner was refused.' }
  if (Test-BackupTaskOwnership -Task $task -Sid 'S-1-5-18' -Executable $expectedExecutable -Arguments $expectedArguments) { throw 'Different task owner was accepted.' }
  foreach ($wrongArguments in @($expectedArguments.Replace($root,'C:\different-root'),$expectedArguments.Replace('run.ps1','verify-production.ps1'))) {
    if (Test-BackupTaskOwnership -Task $task -Sid $currentUser.User.Value -Executable $expectedExecutable -Arguments $wrongArguments) { throw 'Different backup installation or script was accepted.' }
  }
  if (Test-BackupTaskOwnership -Task $task -Sid $currentUser.User.Value -Executable 'C:\wrong-pwsh.exe' -Arguments $expectedArguments) { throw 'Different executable was accepted.' }
}
Write-Host 'PASS: overdue/failure detection, notification failures, retry grace, initialization failure recording and task ownership checks.'
