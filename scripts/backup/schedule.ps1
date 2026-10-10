#Requires -Version 7
[CmdletBinding()]
param([string]$Root = 'C:\LifePilotBackups')
$ErrorActionPreference = 'Stop'
if ((Get-TimeZone).Id -ne 'Tokyo Standard Time') { throw 'Tokyo time zone is required.' }
if (-not (Test-Path -LiteralPath (Join-Path $Root 'last-success.json'))) { throw 'Complete the first successful backup before scheduling.' }
$taskName = 'LifePilot Weekly Encrypted Backup'
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw 'Task already exists; do not overwrite it.' }
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$action = New-ScheduledTaskAction -Execute (Get-Command pwsh.exe).Source -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Root "{1}" -IfDue' -f (Join-Path $PSScriptRoot 'run.ps1'),$Root) -WorkingDirectory $repo
$triggers = @(
  (New-ScheduledTaskTrigger -Weekly -WeeksInterval 1 -DaysOfWeek Sunday -At '20:00'),
  (New-ScheduledTaskTrigger -AtLogOn -User $sid)
)
$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 15) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Principal $principal -Settings $settings | Out-Null
Write-Host 'Setup complete: Sunday 20:00 Japan time; missed weekly backups catch up at the next Windows sign-in.'
Get-ScheduledTaskInfo -TaskName $taskName | Select-Object NextRunTime
