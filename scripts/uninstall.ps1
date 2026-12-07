#Requires -Version 5.1
<#
.SYNOPSIS
  Uninstalls DeepSeek Agent application components for the current user.

  Always removed: shortcuts, the bin entry on the user PATH, bin\, desktop\app, the installed
  engine (agent\node_modules) and the local credential-helper cache.
  Asked separately (default: keep): the default API key in Windows Credential Manager,
  settings (%APPDATA%\DeepSeekAgent), conversation history, desktop app data.
  Source files in this folder are never deleted.

.PARAMETER RemoveCredential  Remove the default API key without asking.
.PARAMETER RemoveSettings    Remove settings without asking.
.PARAMETER RemoveHistory     Remove conversation history and desktop app data without asking.
.PARAMETER KeepData          Keep credential, settings and history without asking.
#>
param([switch]$RemoveCredential, [switch]$RemoveSettings, [switch]$RemoveHistory, [switch]$KeepData)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$Root = Split-Path -Parent $PSScriptRoot
Import-Module (Join-Path $Root 'launcher\DeepSeekAgent.psm1') -Force -DisableNameChecking

function Ask([string]$q) {
    if ($KeepData) { return $false }
    $a = Read-Host "$q [y/N]"
    return ($a -and $a.Trim().ToLowerInvariant().StartsWith('y'))
}
function Remove-IfExists([string]$p) {
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force; Write-Host "  removed $p" }
}

Write-Host 'Stopping DeepSeek Agent processes started from this installation...'
$appDir = Join-Path $Root 'desktop\app'
Get-Process -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and ($_.Path.StartsWith($appDir, [StringComparison]::OrdinalIgnoreCase) -or $_.Path -ieq (Get-DsaEnginePath)) } catch { $false }
} | Stop-Process -Force -ErrorAction SilentlyContinue

Write-Host 'Removing shortcuts...'
Remove-IfExists (Join-Path ([Environment]::GetFolderPath('Programs')) 'DeepSeek Agent.lnk')
Remove-IfExists (Join-Path ([Environment]::GetFolderPath('Desktop')) 'DeepSeek Agent.lnk')

Write-Host 'Removing the deepseek command from the user PATH...'
$bin = Join-Path $Root 'bin'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
try {
    $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($raw) {
        $kind = $key.GetValueKind('Path')
        $entries = @($raw -split ';' | Where-Object { $_ -ne '' })
        $kept = @($entries | Where-Object { $_.TrimEnd('\') -ine $bin.TrimEnd('\') })
        if ($kept.Count -ne $entries.Count) { $key.SetValue('Path', ($kept -join ';'), $kind); Write-Host "  removed $bin from PATH" }
    }
} finally { $key.Close() }

Write-Host 'Removing application components...'
Remove-IfExists $bin
Remove-IfExists $appDir
Remove-IfExists (Join-Path $Root 'agent\node_modules')
Remove-IfExists (Join-Path $env:LOCALAPPDATA 'DeepSeekAgent\cache')

$hasCred = $false
try { $hasCred = $null -ne (Get-DsaDefaultCredential) } catch { }
if ($hasCred -and ($RemoveCredential -or (Ask 'Delete the default DeepSeek API key from Windows Credential Manager?'))) {
    [void](Remove-DsaDefaultCredential); Write-Host "  removed credential '$(Get-DsaCredentialTarget)'"
} elseif ($hasCred) { Write-Host "  kept credential '$(Get-DsaCredentialTarget)'" }

$home_ = Get-DsaHome
if ((Test-Path -LiteralPath $home_) -and ($RemoveSettings -or (Ask "Delete settings ($home_)?"))) { Remove-IfExists $home_ }
elseif (Test-Path -LiteralPath $home_) { Write-Host "  kept settings $home_" }

# Only ever delete DeepSeek Agent's own history folder, never a user-wide XDG_DATA_HOME.
$history = Join-Path $env:LOCALAPPDATA 'DeepSeekAgent\data'
if ($env:XDG_DATA_HOME) { Write-Host "  note: XDG_DATA_HOME is set; history in $env:XDG_DATA_HOME\opencode is not touched." }
$desktopData = Join-Path $env:APPDATA 'local.deepseekagent.desktop'
if (((Test-Path -LiteralPath $history) -or (Test-Path -LiteralPath $desktopData)) -and ($RemoveHistory -or (Ask "Delete conversation history ($history) and desktop app data?"))) {
    Remove-IfExists $history
    Remove-IfExists $desktopData
} else { Write-Host '  kept conversation history' }

Write-Host 'DeepSeek Agent was uninstalled. Source files remain in' $Root
