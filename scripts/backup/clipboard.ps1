function Save-RecoveryKey {
  param([Parameter(Mandatory)][string]$Identity)
  try {
    Set-Clipboard -Value $Identity
    Write-Host 'The backup recovery key is now on your clipboard. Save it in your password manager as LifePilot Backup Recovery Key.'
    Write-Host 'This key is needed if this Windows account or PC is lost. Do not send it through chat.'
    if ((Read-Host 'After saving it, type SAVED to continue') -cne 'SAVED') { throw 'Setup stopped before registering the task.' }
  } finally {
    # Preserve a different value copied by the user while saving the key.
    if ((Get-Clipboard -Raw) -ceq $Identity) { Set-Clipboard -Value '' }
  }
}
