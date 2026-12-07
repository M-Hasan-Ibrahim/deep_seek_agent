#Requires -Version 5.1
<#
.SYNOPSIS
  Installs (or repairs) DeepSeek Agent for the current Windows user. Idempotent; no admin rights.

  * Pinned OpenCode engine            -> agent\node_modules (npm ci, from the official npm registry)
  * `deepseek` command                -> bin\deepseek.exe (+ bin added to the *user* PATH once)
  * Engine config / settings          -> %APPDATA%\DeepSeekAgent (no secrets)
  * Desktop application               -> desktop\app (built from the pinned OpenCode tag + patch)
  * Start menu + desktop shortcuts    -> "DeepSeek Agent"
  * Default API key                   -> Windows Credential Manager (configured on first run)

.PARAMETER SkipDesktop      Do not build/install the desktop application.
.PARAMETER RebuildDesktop   Rebuild the desktop application even if it exists.
.PARAMETER Force            Register the command even if another `deepseek` command exists.
.PARAMETER NoShortcuts      Do not create shortcuts.
.PARAMETER Repair           Verify every component and reinstall what is missing or wrong.
#>
param([switch]$SkipDesktop, [switch]$RebuildDesktop, [switch]$Force, [switch]$NoShortcuts, [switch]$Repair)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$Root = Split-Path -Parent $PSScriptRoot
Import-Module (Join-Path $Root 'launcher\DeepSeekAgent.psm1') -Force -DisableNameChecking

function Step([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Ok([string]$m) { Write-Host "    $m" -ForegroundColor Green }
function Note([string]$m) { Write-Host "    $m" -ForegroundColor DarkGray }

function Invoke-Native {
    param([string]$File, [string[]]$Arguments, [string]$WorkingDirectory = $Root)
    Push-Location $WorkingDirectory
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $File @Arguments 2>&1 | ForEach-Object { Note "$_" }
        if ($LASTEXITCODE -ne 0) { throw "'$File $($Arguments -join ' ')' failed (exit $LASTEXITCODE)" }
    } finally { $ErrorActionPreference = $old; Pop-Location }
}

# --------------------------------------------------------------------------------------
Step 'Checking environment'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if ((New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Warning 'You are running elevated. DeepSeek Agent installs per-user and does not need administrator rights.'
}
$versions = Get-Content -LiteralPath (Join-Path $Root 'versions.json') -Raw | ConvertFrom-Json
$node = Get-Command node -ErrorAction SilentlyContinue
$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $node -or -not $npm) { throw 'Node.js (with npm) is required: install it from https://nodejs.org (LTS) and re-run.' }
$nodeVersion = (& node --version).TrimStart('v')
if ([version]($nodeVersion -replace '-.*$', '') -lt [version]'20.0.0') { throw "Node.js 20+ is required (found $nodeVersion)." }
Ok "Node.js $nodeVersion, npm $((& npm.cmd --version))"
$git = Get-Command git -ErrorAction SilentlyContinue
if ($git) { Ok "git $((& git --version) -replace 'git version ', '')" } elseif (-not $SkipDesktop) { throw 'git is required to build the desktop app (or use -SkipDesktop).' }

# --------------------------------------------------------------------------------------
Step "Agent engine (OpenCode $($versions.opencode.cliVersion), pinned)"
$engine = Get-DsaEnginePath
$installed = if (Test-Path -LiteralPath $engine) { (& $engine --version 2>$null | Select-Object -First 1) } else { $null }
if ($installed -eq $versions.opencode.cliVersion) {
    Ok "already installed ($installed)"
} else {
    if ($installed) { Note "found $installed, installing pinned $($versions.opencode.cliVersion)" }
    $agentDir = Join-Path $Root 'agent'
    if (Test-Path -LiteralPath (Join-Path $agentDir 'package-lock.json')) {
        Invoke-Native npm.cmd @('ci', '--no-audit', '--no-fund') $agentDir
    } else {
        Invoke-Native npm.cmd @('install', '--no-audit', '--no-fund') $agentDir
    }
    $installed = (& $engine --version 2>$null | Select-Object -First 1)
    if ($installed -ne $versions.opencode.cliVersion) { throw "Engine installation failed (got '$installed')." }
    Ok "installed OpenCode $installed"
}

# --------------------------------------------------------------------------------------
Step 'deepseek command shim'
$bin = Join-Path $Root 'bin'
$shim = Join-Path $bin 'deepseek.exe'
$shimSrc = Join-Path $Root 'launcher\shim'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$needShim = -not (Test-Path -LiteralPath $shim)
if (-not $needShim) {
    $srcTime = (Get-ChildItem -LiteralPath (Join-Path $shimSrc 'src') -Recurse | Measure-Object LastWriteTime -Maximum).Maximum
    $needShim = (Get-Item -LiteralPath $shim).LastWriteTime -lt $srcTime
}
if ($needShim) {
    $cargo = Get-Command cargo -ErrorAction SilentlyContinue
    if ($cargo) {
        Invoke-Native cargo @('build', '--release', '--quiet') $shimSrc
        Copy-Item -LiteralPath (Join-Path $shimSrc 'target\release\deepseek.exe') -Destination $shim -Force
        Ok "built $shim"
    } else {
        # Fallback without Rust: a .cmd shim (works, but cmd.exe may ask "Terminate batch job?" after Ctrl+C).
        $cmd = "@echo off`r`n""%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"" -NoLogo -NoProfile -ExecutionPolicy Bypass -File ""%~dp0..\launcher\deepseek.ps1"" %*`r`nexit /b %ERRORLEVEL%`r`n"
        [IO.File]::WriteAllText((Join-Path $bin 'deepseek.cmd'), $cmd, (New-Object Text.ASCIIEncoding))
        Ok 'Rust not found: created bin\deepseek.cmd fallback shim'
    }
} else { Ok "up to date ($shim)" }

# --------------------------------------------------------------------------------------
Step 'Registering the deepseek command (user PATH)'
$conflicts = @(Get-Command deepseek -All -ErrorAction SilentlyContinue | Where-Object {
        -not ($_.Source -and $_.Source.StartsWith($bin, [StringComparison]::OrdinalIgnoreCase))
    })
if ($conflicts.Count -gt 0) {
    $list = ($conflicts | ForEach-Object { "$($_.CommandType): $(if ($_.Source) { $_.Source } else { $_.Name })" }) -join '; '
    if (-not $Force) { throw "Another 'deepseek' command already exists ($list). Nothing was changed. Re-run with -Force to register anyway (the existing command keeps priority where it appears earlier)." }
    Write-Warning "Existing 'deepseek' command(s) kept: $list"
}
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
try {
    $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $kind = if ($raw) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
    $entries = @($raw -split ';' | Where-Object { $_ -ne '' })
    if (@($entries | Where-Object { $_.TrimEnd('\') -ieq $bin.TrimEnd('\') }).Count -gt 0) {
        Ok "already on user PATH ($bin)"
    } else {
        $new = (@($entries) + $bin) -join ';'
        $key.SetValue('Path', $new, $kind)
        Ok "added $bin to user PATH"
        $changed = $true
    }
} finally { $key.Close() }
if (Get-Variable -Name changed -ErrorAction SilentlyContinue) {
    # Tell Explorer/new terminals that the environment changed (no reboot or logoff needed).
    if (-not ('DeepSeekAgent.EnvBroadcast' -as [type])) {
        Add-Type -Namespace DeepSeekAgent -Name EnvBroadcast -MemberDefinition @'
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
'@
    }
    $r = [UIntPtr]::Zero
    [void][DeepSeekAgent.EnvBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r)
}
if (-not (($env:Path -split ';') -contains $bin)) { $env:Path = "$env:Path;$bin" }

# --------------------------------------------------------------------------------------
Step 'Configuration (no secrets)'
$settingsFile = Join-Path (Get-DsaHome) 'settings.json'
if (-not (Test-Path -LiteralPath $settingsFile)) { Save-DsaSettings (Get-DsaSettings); Ok "created $settingsFile" } else { Ok "kept existing $settingsFile" }
$cfg = Write-DsaEngineConfig
Ok "engine config: $cfg"
New-Item -ItemType Directory -Force -Path (Get-DsaDataHome) | Out-Null
Ok "conversation history: $(Join-Path (Get-DsaDataHome) 'opencode')"

# --------------------------------------------------------------------------------------
$desktopExe = Get-DsaDesktopExe
if (-not $SkipDesktop) {
    Step 'Desktop application'
    if ($RebuildDesktop -or -not (Test-Path -LiteralPath $desktopExe)) {
        Note 'Building from the pinned OpenCode source (first build takes 10-20 minutes)...'
        & (Join-Path $Root 'desktop\build-desktop.ps1')
        if (-not (Test-Path -LiteralPath $desktopExe)) { throw 'Desktop build failed.' }
    }
    Ok "ready: $desktopExe"
}

if (-not $NoShortcuts -and (Test-Path -LiteralPath $desktopExe)) {
    Step 'Shortcuts'
    $shell = New-Object -ComObject WScript.Shell
    foreach ($dir in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {
        $lnk = Join-Path $dir 'DeepSeek Agent.lnk'
        $s = $shell.CreateShortcut($lnk)
        $s.TargetPath = $desktopExe
        $s.WorkingDirectory = Split-Path -Parent $desktopExe
        $s.IconLocation = "$desktopExe,0"
        $s.Description = 'DeepSeek Agent - AI coding agent (DeepSeek API, OpenCode engine)'
        $s.Save()
        Ok $lnk
    }
}

# --------------------------------------------------------------------------------------
Step 'Verifying installation'
& (Join-Path $PSScriptRoot 'doctor.ps1') -Offline
$doctorExit = $LASTEXITCODE
Write-Host ''
if ($doctorExit -ne 0 -and -not $SkipDesktop) { Write-Warning 'Some checks failed; see above. Run scripts\repair.ps1 after fixing the cause.' }
Write-Host 'DeepSeek Agent is installed.' -ForegroundColor Green
Write-Host '  Open a NEW PowerShell window and run:  deepseek' -ForegroundColor Green
Write-Host '  The first run asks for your DeepSeek API key and stores it in Windows Credential Manager.'
Write-Host '  Desktop app: Start menu > DeepSeek Agent, or `deepseek --desktop`.'
