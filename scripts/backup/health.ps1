function Get-BackupHealth {
  param([string]$Root,[DateTimeOffset]$Now = [DateTimeOffset]::UtcNow)
  try {
    $lastRun = $null
    if (Test-Path -LiteralPath (Join-Path $Root 'last-run.json')) { $lastRun = Get-Content -LiteralPath (Join-Path $Root 'last-run.json') -Raw | ConvertFrom-Json }
    if ($lastRun -and $lastRun.status -in @('running','failure')) {
      if (($Now - [DateTimeOffset]::Parse($lastRun.at)).TotalHours -lt 1) { return 'retry-pending' }
      return 'failed-or-interrupted'
    }
    $successFile = Join-Path $Root 'last-success.json'
    if (-not (Test-Path -LiteralPath $successFile)) { return 'no-success' }
    $success = Get-Content -LiteralPath $successFile -Raw | ConvertFrom-Json
    if ($success.status -ne 'success') { return 'invalid-status' }
    if (($Now - [DateTimeOffset]::Parse($success.at)).TotalDays -ge 8) { return 'overdue' }
    return 'healthy'
  } catch { return 'unreadable-status' }
}

function Invoke-BackupMonitor {
  param([string]$Root,[DateTimeOffset]$Now = [DateTimeOffset]::UtcNow,[scriptblock]$Notifier = {
    $popup = New-Object -ComObject WScript.Shell
    [void]$popup.Popup('LifePilotのバックアップが失敗したか、8日以上取得されていません。保存先の backup-alert.json を確認し、手動バックアップを実行してください。',120,'LifePilot バックアップ要確認',48)
  })
  $health = Get-BackupHealth -Root $Root -Now $Now
  $record = @{ at=$Now.ToString('o'); health=$health; notificationDelivered=$false }
  $alert = $health -notin @('healthy','retry-pending')
  $failed = $false
  # Durable local evidence remains even if the desktop notification fails.
  try { $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Root 'backup-alert.json') -Encoding utf8 } catch { $failed = $true }
  if ($alert) {
    try { & $Notifier; $record.notificationDelivered=$true } catch { $failed=$true }
    try { $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Root 'backup-alert.json') -Encoding utf8 } catch { $failed=$true }
  }
  if ($failed) { Write-Warning 'Backup health notification or status write failed. Inspect Task Scheduler and directory access.'; return 1 }
  if ($alert) { return 1 }
  return 0
}
