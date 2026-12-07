#Requires -Version 5.1
<#
.SYNOPSIS
  Updates DeepSeek Agent while preserving the default API key, settings, conversation history
  and workspace preferences (none of them are touched by this script).

  Default (no parameters):
    1. If this folder is a git checkout with a clean tree: `git pull --ff-only` (asks first).
    2. Re-applies the pinned versions (engine, shim, config, desktop app) via install.ps1 -Repair.
    3. Reports whether a newer OpenCode engine exists - it is NOT installed automatically.

  -EngineVersion X.Y.Z  Move the pinned engine to X.Y.Z (same major version only, unless -AllowMajor):
    updates versions.json + agent\package.json, rebuilds the desktop app from tag vX.Y.Z with the
    DeepSeek Agent patch, runs the automated test suite and rolls back on any failure.
#>
param([string]$EngineVersion, [switch]$AllowMajor, [switch]$NoPull, [switch]$Yes)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$Root = Split-Path -Parent $PSScriptRoot
$versionsFile = Join-Path $Root 'versions.json'
$pkgFile = Join-Path $Root 'agent\package.json'

function Confirm-Step([string]$q) {
    if ($Yes) { return $true }
    $a = Read-Host "$q [y/N]"
    return ($a -and $a.Trim().ToLowerInvariant().StartsWith('y'))
}
function Invoke-Git([string[]]$a) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & git -C $Root @a 2>&1 | ForEach-Object { "$_" }; return [pscustomobject]@{ Code = $LASTEXITCODE; Out = $out } }
    finally { $ErrorActionPreference = $old }
}

# 1. DeepSeek Agent itself
if (-not $NoPull -and (Test-Path -LiteralPath (Join-Path $Root '.git'))) {
    $status = Invoke-Git @('status', '--porcelain')
    if ($status.Out) { Write-Warning 'Local changes present; skipping git pull.' }
    elseif (Confirm-Step 'Pull the latest DeepSeek Agent version from the git remote?') {
        $r = Invoke-Git @('pull', '--ff-only')
        $r.Out | ForEach-Object { Write-Host "  $_" }
        if ($r.Code -ne 0) { throw 'git pull failed; nothing else was changed.' }
    }
}

$versions = Get-Content -LiteralPath $versionsFile -Raw | ConvertFrom-Json
$current = $versions.opencode.cliVersion

# 2. Optional engine move
if ($EngineVersion) {
    if ($EngineVersion -notmatch '^\d+\.\d+\.\d+$') { throw "Invalid version '$EngineVersion'." }
    if (([version]$EngineVersion).Major -ne ([version]$current).Major -and -not $AllowMajor) {
        throw "Refusing to move from $current to major version $EngineVersion without -AllowMajor (untested major update)."
    }
    $published = (& npm.cmd view "opencode-ai@$EngineVersion" version 2>$null)
    if ($published -ne $EngineVersion) { throw "opencode-ai@$EngineVersion is not published on npm." }
    if (-not (Confirm-Step "Move the engine from $current to $EngineVersion (desktop app will be rebuilt and tests run)?")) { exit 0 }

    $backupVersions = Get-Content -LiteralPath $versionsFile -Raw
    $backupPkg = Get-Content -LiteralPath $pkgFile -Raw
    $lockFile = Join-Path $Root 'agent\package-lock.json'
    $backupLock = if (Test-Path -LiteralPath $lockFile) { Get-Content -LiteralPath $lockFile -Raw } else { $null }
    try {
        $versions.opencode.cliVersion = $EngineVersion
        $versions.opencode.desktopSourceTag = "v$EngineVersion"
        [IO.File]::WriteAllText($versionsFile, ($versions | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
        $pkg = $backupPkg | ConvertFrom-Json
        $pkg.dependencies.'opencode-ai' = $EngineVersion
        [IO.File]::WriteAllText($pkgFile, ($pkg | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
        Push-Location (Join-Path $Root 'agent')
        try { & npm.cmd install --no-audit --no-fund; if ($LASTEXITCODE) { throw 'npm install failed' } } finally { Pop-Location }
        & (Join-Path $Root 'desktop\build-desktop.ps1') -Clean
        & (Join-Path $Root 'tests\run-tests.ps1')
        if ($LASTEXITCODE -ne 0) { throw 'Automated tests failed with the new engine.' }
        Write-Host "Engine moved to $EngineVersion and tests passed." -ForegroundColor Green
    } catch {
        Write-Warning "Update failed: $($_.Exception.Message). Rolling back to $current."
        [IO.File]::WriteAllText($versionsFile, $backupVersions, (New-Object Text.UTF8Encoding($false)))
        [IO.File]::WriteAllText($pkgFile, $backupPkg, (New-Object Text.UTF8Encoding($false)))
        if ($backupLock) { [IO.File]::WriteAllText($lockFile, $backupLock, (New-Object Text.UTF8Encoding($false))) }
        & (Join-Path $PSScriptRoot 'install.ps1') -Repair -RebuildDesktop
        exit 1
    }
}

# 3. Re-apply pinned state
& (Join-Path $PSScriptRoot 'install.ps1') -Repair

# 4. Report (never install) newer engine versions
$latest = (& npm.cmd view opencode-ai version 2>$null)
$pinned = (Get-Content -LiteralPath $versionsFile -Raw | ConvertFrom-Json).opencode.cliVersion
if ($latest -and $latest -ne $pinned) {
    Write-Host "A newer OpenCode engine is available: $latest (pinned: $pinned)." -ForegroundColor Yellow
    Write-Host "It is not installed automatically. To test and adopt it: scripts\update.ps1 -EngineVersion $latest"
} elseif ($latest) { Write-Host "Engine is current ($pinned)." }
