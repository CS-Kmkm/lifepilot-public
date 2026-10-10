function Test-BackupTaskOwnership {
  param($Task,[string]$Sid,[string]$Root,[string]$ScriptDirectory)
  try {
    $owner = $Task.Principal.UserId
    if ($owner -notlike 'S-1-*') { $owner = [Security.Principal.NTAccount]::new($owner).Translate([Security.Principal.SecurityIdentifier]).Value }
    return ($owner -eq $Sid -and $Task.Actions.Count -eq 1 -and $Task.Actions[0].Arguments.Contains(('"{0}"' -f $Root)) -and $Task.Actions[0].Arguments.Contains($ScriptDirectory))
  } catch { return $false }
}
