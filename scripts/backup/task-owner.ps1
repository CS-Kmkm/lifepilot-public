function Test-BackupTaskOwnership {
  param($Task,[string]$Sid,[string]$Executable,[string]$Arguments)
  try {
    $owner = $Task.Principal.UserId
    if ($owner -notlike 'S-1-*') { $owner = [Security.Principal.NTAccount]::new($owner).Translate([Security.Principal.SecurityIdentifier]).Value }
    return ($owner -eq $Sid -and $Task.Actions.Count -eq 1 -and [string]::Equals($Task.Actions[0].Execute,$Executable,[StringComparison]::OrdinalIgnoreCase) -and [string]::Equals($Task.Actions[0].Arguments,$Arguments,[StringComparison]::OrdinalIgnoreCase))
  } catch { return $false }
}
