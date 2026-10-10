#Requires -Version 7
[CmdletBinding()]
param([string]$Root = 'C:\LifePilotBackups', [switch]$Update)
$ErrorActionPreference = 'Stop'
if ((Get-TimeZone).Id -ne 'Tokyo Standard Time') { throw 'Tokyo time zone is required.' }
if (-not (Test-Path -LiteralPath (Join-Path $Root 'last-success.json'))) { throw 'Complete the first successful backup before scheduling.' }
$taskName = 'LifePilot Weekly Encrypted Backup'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
. (Join-Path $PSScriptRoot 'task-owner.ps1')
foreach ($name in @($taskName,'LifePilot Backup Health Check')) {
  $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($existing) {
    if (-not $Update) { throw 'Task already exists; use -Update for this installation.' }
    $expectedScript = if ($name -eq $taskName) { 'run.ps1' } else { 'monitor.ps1' }
    $expectedArguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Root "{1}"' -f (Join-Path $PSScriptRoot $expectedScript),$Root
    if ($name -eq $taskName) { $expectedArguments += ' -IfDue' }
    if (-not (Test-BackupTaskOwnership -Task $existing -Sid $sid -Executable (Get-Command pwsh.exe).Source -Arguments $expectedArguments)) { throw 'Existing task does not belong to this installation; do not replace it.' }
  }
}
$action = New-ScheduledTaskAction -Execute (Get-Command pwsh.exe).Source -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Root "{1}" -IfDue' -f (Join-Path $PSScriptRoot 'run.ps1'),$Root) -WorkingDirectory $repo
$triggers = @(
  (New-ScheduledTaskTrigger -Weekly -WeeksInterval 1 -DaysOfWeek Sunday -At '20:00'),
  (New-ScheduledTaskTrigger -AtLogOn -User $sid)
)
$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 15) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Force:$Update | Out-Null
$monitorAction = New-ScheduledTaskAction -Execute (Get-Command pwsh.exe).Source -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Root "{1}"' -f (Join-Path $PSScriptRoot 'monitor.ps1'),$Root) -WorkingDirectory $repo
$signIn = New-ScheduledTaskTrigger -AtLogOn -User $sid
$signIn.Delay = 'PT5M'
$monitorTriggers = @((New-ScheduledTaskTrigger -Daily -At '22:00'),$signIn)
$monitorSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'LifePilot Backup Health Check' -Action $monitorAction -Trigger $monitorTriggers -Principal $principal -Settings $monitorSettings -Force:$Update | Out-Null
Write-Host 'Setup complete: Sunday 20:00 Japan time; missed weekly backups catch up at the next Windows sign-in.'
Get-ScheduledTaskInfo -TaskName $taskName | Select-Object NextRunTime
