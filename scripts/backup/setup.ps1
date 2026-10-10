#Requires -Version 7
[CmdletBinding()]
param([string]$Root = 'C:\LifePilotBackups')
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Windows is required.' }
if ((Get-TimeZone).Id -ne 'Tokyo Standard Time') { throw 'Set Windows time zone to Tokyo before registering the weekly schedule.' }
$Root = [IO.Path]::GetFullPath($Root)
$cursor = $Root
while ($cursor) {
  if ((Test-Path -LiteralPath $cursor) -and ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Backup paths must not contain links.' }
  $cursor = [IO.Path]::GetDirectoryName($cursor)
}
$configDirectory = Join-Path $Root 'config'
if (Test-Path -LiteralPath (Join-Path $configDirectory 'config.json')) { throw 'Configuration already exists; do not overwrite it.' }
New-Item -ItemType Directory -Force -Path $Root,$configDirectory | Out-Null
# Current user and SYSTEM only. Do not use inherited broadly readable backup folders.
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
foreach ($principalSid in @($sid,'S-1-5-18')) {
  $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($principalSid),'FullControl','ContainerInherit,ObjectInherit','None','Allow')
  $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $Root -AclObject $acl
Set-Acl -LiteralPath $configDirectory -AclObject $acl
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$toolRoot = Join-Path $repo '.data\backup-tools'
$ageExe = Join-Path $toolRoot 'age\age.exe'
$pgBin = Join-Path $toolRoot 'pgsql\bin'
foreach ($tool in @($ageExe,(Join-Path $toolRoot 'age\age-keygen.exe'),(Join-Path $pgBin 'pg_dump.exe'),(Join-Path $pgBin 'pg_restore.exe'))) {
  if (-not (Test-Path -LiteralPath $tool -PathType Leaf)) { throw 'Required backup tools are missing.' }
}
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$caPath = (Read-Host 'Downloaded Supabase CA certificate file path').Trim('"')
$ca = Get-Content -LiteralPath $caPath -Raw
if ($ca -notmatch '-----BEGIN CERTIFICATE-----') { throw 'Select the downloaded CA certificate (PEM).' }
$caFile = Join-Path $configDirectory 'supabase-ca.crt'
[IO.File]::WriteAllText($caFile,$ca,[Text.UTF8Encoding]::new($false))
$password = Read-Host 'Original Supabase DB password (not URL-encoded)' -AsSecureString
# age-keygen writes the secret to stdout only when captured here; never print it.
$keyLines = & (Join-Path $toolRoot 'age\age-keygen.exe') 2>$null
if ($LASTEXITCODE -ne 0) { throw 'Could not create encryption key.' }
$identity = ($keyLines | Where-Object { $_ -like 'AGE-SECRET-KEY-*' } | Select-Object -First 1)
if (-not $identity) { throw 'Encryption key generation failed.' }
$recipient = $identity | & (Join-Path $toolRoot 'age\age-keygen.exe') -y 2>$null
if ($LASTEXITCODE -ne 0 -or $recipient -notlike 'age1*') { throw 'Recipient generation failed.' }
Set-Clipboard -Value $identity
Write-Host 'The backup recovery key is now on your clipboard. Save it in your password manager as LifePilot Backup Recovery Key.'
Write-Host 'This key is needed if this Windows account or PC is lost. Do not send it through chat.'
if ((Read-Host 'After saving it, type SAVED to continue') -cne 'SAVED') { throw 'Setup stopped before registering the task.' }
Set-Clipboard -Value ''
$identitySecret = ConvertTo-SecureString $identity -AsPlainText -Force
@{ Password = $password; Identity = $identitySecret } | Export-Clixml -LiteralPath (Join-Path $configDirectory 'secrets.xml')
$identity = $null; $keyLines = $null
$config = @{ version = 1; root = $Root; host = 'aws-0-ap-northeast-1.pooler.supabase.com'; port = 5432; user = 'postgres.<project-ref>'; caFile = $caFile; ageExe = $ageExe; pgBin = $pgBin; nodeExe = $nodeExe; recipient = $recipient.Trim() }
$config | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $configDirectory 'config.json') -Encoding utf8
# Do not register a broken task: first backup and encrypted archive verification must succeed.
& (Get-Command pwsh.exe).Source -NoProfile -File (Join-Path $PSScriptRoot 'run.ps1') -Root $Root
if ($LASTEXITCODE -ne 0) { throw 'First backup failed. The task was not registered.' }
& (Join-Path $PSScriptRoot 'schedule.ps1') -Root $Root
