#Requires -Version 5.1
<#
.SYNOPSIS
  DeepSeek Agent diagnostics. Never prints secrets (keys are shown only as sk-********1234).
.PARAMETER Offline
  Skip network checks.
.PARAMETER NoColor
  Plain output (used by the desktop app).
#>
param([switch]$Offline, [switch]$NoColor)

$ErrorActionPreference = 'Continue'
Set-StrictMode -Version 2.0
Import-Module (Join-Path $PSScriptRoot '..\launcher\DeepSeekAgent.psm1') -Force -DisableNameChecking

$script:fail = 0
$script:warn = 0
function Out-Check([string]$Status, [string]$Name, [string]$Detail) {
    $color = @{ PASS = 'Green'; WARN = 'Yellow'; FAIL = 'Red'; INFO = 'Gray' }[$Status]
    if ($Status -eq 'FAIL') { $script:fail++ }
    if ($Status -eq 'WARN') { $script:warn++ }
    $line = '[{0}] {1}{2}' -f $Status, $Name, $(if ($Detail) { " - $(Protect-DsaText $Detail)" } else { '' })
    if ($NoColor) { Write-Output $line } else { Write-Host $line -ForegroundColor $color }
}

$root = Get-DsaInstallRoot
Out-Check INFO 'DeepSeek Agent' "$(Get-DsaVersion) at $root"
Out-Check INFO 'Windows' ([Environment]::OSVersion.VersionString)
Out-Check INFO 'PowerShell' $PSVersionTable.PSVersion.ToString()

# Privileges
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin) { Out-Check WARN 'Privileges' 'Running elevated. DeepSeek Agent is meant to run as a normal user.' } else { Out-Check PASS 'Privileges' 'running as a standard (non-elevated) user' }

# Engine
$engine = Get-DsaEnginePath
if (Test-Path -LiteralPath $engine) {
    $v = (& $engine --version 2>$null | Select-Object -First 1)
    $expected = (Get-Content -LiteralPath (Join-Path $root 'agent\package.json') -Raw | ConvertFrom-Json).dependencies.'opencode-ai'
    if ($v -eq $expected) { Out-Check PASS 'Agent engine' "OpenCode $v" } else { Out-Check FAIL 'Agent engine' "version $v, expected pinned $expected (run scripts\repair.ps1)" }
} else { Out-Check FAIL 'Agent engine' "missing: $engine (run scripts\repair.ps1)" }

$plugin = Get-DsaPluginPath
if (Test-Path -LiteralPath $plugin) { Out-Check PASS 'Credential plugin' $plugin } else { Out-Check FAIL 'Credential plugin' "missing: $plugin" }

foreach ($tool in 'node', 'git') {
    $c = Get-Command $tool -ErrorAction SilentlyContinue
    if ($c) { Out-Check PASS "Tool: $tool" ((& $tool --version 2>$null | Select-Object -First 1)) } else { Out-Check WARN "Tool: $tool" 'not found on PATH (optional, but useful for the agent)' }
}

# Configuration
$cfg = Get-DsaEngineConfigPath
if (Test-Path -LiteralPath $cfg) {
    try {
        $j = Get-Content -LiteralPath $cfg -Raw | ConvertFrom-Json
        $pluginOk = @($j.plugin) | Where-Object { $_ -eq ([Uri]$plugin).AbsoluteUri }
        $placeholder = $j.provider.deepseek.options.apiKey -like 'dsa-placeholder*'
        if ($pluginOk -and $placeholder) { Out-Check PASS 'Engine config' "$cfg (model $($j.model), base URL $($j.provider.deepseek.options.baseURL))" }
        else { Out-Check FAIL 'Engine config' "$cfg is out of date (run scripts\repair.ps1)" }
    } catch { Out-Check FAIL 'Engine config' "$cfg is not valid JSON" }
} else { Out-Check FAIL 'Engine config' "missing: $cfg (run scripts\repair.ps1)" }
$settings = Get-DsaSettings
Out-Check INFO 'Settings' "model=$($settings.model) permissionMode=$($settings.permissionMode) trustProjectConfig=$($settings.trustProjectConfig)"
Out-Check INFO 'Conversation history' (Join-Path (Get-DsaDataHome) 'opencode')

# Credentials (never print the key)
$cred = $null
try {
    $cred = Get-DsaDefaultCredential
    if ($cred) { Out-Check PASS 'Default API key' "$($cred.Label) ($(Get-DsaFingerprint $cred.Key)) in Windows Credential Manager [$(Get-DsaCredentialTarget)]" }
    else { Out-Check WARN 'Default API key' "not configured - run 'deepseek --set-default'" }
} catch { Out-Check FAIL 'Default API key' "Credential Manager error: $($_.Exception.Message)" }

foreach ($scope in 'User', 'Machine') {
    if ([Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY', $scope)) {
        Out-Check WARN "Persistent DEEPSEEK_API_KEY ($scope)" 'a plaintext key is stored in your environment variables. DeepSeek Agent does not need it; consider removing it.'
    }
}

# Command registration
$bin = Join-Path $root 'bin'
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$onPath = @($userPath -split ';' | Where-Object { $_.TrimEnd('\') -ieq $bin.TrimEnd('\') }).Count -gt 0
if ((Test-Path -LiteralPath (Join-Path $bin 'deepseek.exe')) -and $onPath) { Out-Check PASS 'deepseek command' "$bin\deepseek.exe (on user PATH)" }
else { Out-Check FAIL 'deepseek command' 'not registered (run scripts\install.ps1)' }
$cmds = @(Get-Command deepseek -All -ErrorAction SilentlyContinue | Where-Object { $_.Source -and -not $_.Source.StartsWith($bin, [StringComparison]::OrdinalIgnoreCase) })
if ($cmds.Count -gt 0) { Out-Check WARN 'Command conflict' ("other 'deepseek' commands exist: " + (($cmds | ForEach-Object { "$($_.CommandType) $($_.Source)" }) -join '; ')) }

# Desktop
$desktop = Get-DsaDesktopExe
if (Test-Path -LiteralPath $desktop) { Out-Check PASS 'Desktop app' "$desktop ($((Get-Item -LiteralPath $desktop).VersionInfo.ProductVersion))" } else { Out-Check FAIL 'Desktop app' "missing: $desktop (run scripts\install.ps1)" }
$startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'DeepSeek Agent.lnk'
$deskLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'DeepSeek Agent.lnk'
if (Test-Path -LiteralPath $startMenu) { Out-Check PASS 'Start menu shortcut' $startMenu } else { Out-Check WARN 'Start menu shortcut' 'missing' }
if (Test-Path -LiteralPath $deskLnk) { Out-Check PASS 'Desktop shortcut' $deskLnk } else { Out-Check WARN 'Desktop shortcut' 'missing' }

# Network
if (-not $Offline) {
    $base = Get-DsaBaseUrl
    $probe = Invoke-DsaApiGet -Key 'sk-doctor-connectivity-probe' -Path '/models' -TimeoutSec 15
    if ($probe.Status -eq 0) { Out-Check FAIL 'DeepSeek API reachable' "$base - $($probe.Error)" }
    else { Out-Check PASS 'DeepSeek API reachable' "$base (HTTP $($probe.Status) for an unauthenticated probe, as expected)" }
    if ($cred) {
        $r = Test-DsaApiKey -Key $cred.Key -Model $settings.model
        if ($r.Ok) { Out-Check PASS 'Default key validation' $r.Message } else { Out-Check FAIL 'Default key validation' $r.Message }
    }
}
$cred = $null

Write-Output ''
Write-Output ("Summary: {0} failure(s), {1} warning(s)." -f $script:fail, $script:warn)
exit ([int]($script:fail -gt 0))
