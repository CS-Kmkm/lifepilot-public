#Requires -Version 7
[CmdletBinding()]
param([string]$Root = 'C:\LifePilotBackups')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'health.ps1')
exit (Invoke-BackupMonitor -Root $Root)
