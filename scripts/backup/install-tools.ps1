#Requires -Version 7
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$root = Join-Path $repo '.data\backup-tools'
New-Item -ItemType Directory -Path $root -Force | Out-Null
$packages = @(
  @{ Name='postgresql-18.6-5-windows-x64-binaries.zip'; Url='https://get.enterprisedb.com/postgresql/postgresql-18.6-5-windows-x64-binaries.zip'; Hash='E2246BA91D22345BC3D017586C09EDE52D9DF180B1EEB480F050445F1CAD84E2'; Exe='pgsql\bin\pg_dump.exe' },
  @{ Name='age-v1.3.2-windows-amd64.zip'; Url='https://github.com/FiloSottile/age/releases/download/v1.3.2/age-v1.3.2-windows-amd64.zip'; Hash='f48d8f8f9ebe903ab5027ed067652f2cc1db94bc206976430133b905dcd8e8c7'; Exe='age\age.exe' }
)
foreach ($package in $packages) {
  $archive = Join-Path $root $package.Name
  if (-not (Test-Path -LiteralPath $archive)) { Invoke-WebRequest -Uri $package.Url -OutFile $archive }
  if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $package.Hash) { throw ('Checksum mismatch: ' + $package.Name + '. Stop without installing.') }
  if (-not (Test-Path -LiteralPath (Join-Path $root $package.Exe))) {
    if ($package.Exe -like 'pgsql*') {
      & tar.exe -xf $archive -C $root pgsql/bin pgsql/lib pgsql/share
      if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL extraction failed.' }
    } else { Expand-Archive -LiteralPath $archive -DestinationPath $root }
  }
}
& (Join-Path $root 'pgsql\bin\pg_dump.exe') --version
if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL client check failed.' }
& (Join-Path $root 'age\age.exe') --version
if ($LASTEXITCODE -ne 0) { throw 'age check failed.' }
Write-Host 'Portable clients ready. No PostgreSQL service was installed.'
