#Requires -Version 5.1
<#
.SYNOPSIS
  Builds the "DeepSeek Agent" desktop app from the official OpenCode source (pinned tag)
  plus the small DeepSeek Agent patch, and places the unpacked app in desktop\app.

  Steps: clone pinned tag -> materialize git symlinks (Windows) -> apply patch ->
         bun install -> electron-vite build -> electron-builder --dir -> copy to desktop\app
.PARAMETER Clean
  Delete the build checkout first.
#>
param([switch]$Clean)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$Root = Split-Path -Parent $PSScriptRoot
$Versions = Get-Content -LiteralPath (Join-Path $Root 'versions.json') -Raw | ConvertFrom-Json
$Tag = $Versions.opencode.desktopSourceTag
$Repo = $Versions.opencode.repository
$BunVersion = $Versions.build.bun
$BuildDir = Join-Path $PSScriptRoot 'build'
$Src = Join-Path $BuildDir 'opencode'
$Patch = Join-Path $PSScriptRoot 'patches\deepseek-agent-desktop.patch'
$AppDir = Join-Path $PSScriptRoot 'app'
$Tools = Join-Path $Root '.tools'

function Invoke-Native {
    # Native tools (git, bun) write progress to stderr; in Windows PowerShell 5.1 that must not
    # be treated as a terminating error. Success is decided by the exit code only.
    param([string]$File, [string[]]$Arguments, [string]$WorkingDirectory)
    Push-Location $WorkingDirectory
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $File @Arguments 2>&1 | ForEach-Object { "$_" }
        if ($LASTEXITCODE -ne 0) { throw "'$File $($Arguments -join ' ')' failed with exit code $LASTEXITCODE" }
    } finally { $ErrorActionPreference = $old; Pop-Location }
}

function Invoke-Quiet {
    # Runs a native command, discards its output, returns the exit code.
    param([string]$File, [string[]]$Arguments)
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $File @Arguments *> $null; return $LASTEXITCODE } finally { $ErrorActionPreference = $old }
}

# 1. Pinned bun (build-time only, installed locally under .tools, not globally)
$bun = Join-Path $Tools 'node_modules\bun\bin\bun.exe'
if (-not (Test-Path -LiteralPath $bun) -or ((& $bun --version) -ne $BunVersion)) {
    New-Item -ItemType Directory -Force -Path $Tools | Out-Null
    Invoke-Native npm @('install', '--no-audit', '--no-fund', "bun@$BunVersion") $Tools
}
$env:PATH = "$(Split-Path $bun);$env:PATH"

# 2. Source checkout at the pinned tag
if ($Clean -and (Test-Path -LiteralPath $Src)) { Remove-Item -LiteralPath $Src -Recurse -Force }
if (-not (Test-Path -LiteralPath $Src)) {
    New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null
    Invoke-Native git @('-c', 'advice.detachedHead=false', 'clone', '--depth', '1', '--branch', $Tag, $Repo, 'opencode') $BuildDir
}
$old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
$head = (& git -C $Src describe --tags --exact-match 2>$null)
$ErrorActionPreference = $old
if ($head -ne $Tag) { throw "Build checkout is at '$head', expected '$Tag'. Re-run with -Clean." }

# 3. Windows checkouts store git symlinks as small text files; replace them with copies.
$links = git -C $Src ls-files -s | Where-Object { $_ -match '^120000 ' } | ForEach-Object { ($_ -split "`t", 2)[1] }
foreach ($l in $links) {
    $p = Join-Path $Src $l
    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { continue }
    if ((Get-Item -LiteralPath $p).Length -ge 512) { continue }          # already materialized
    $target = ([IO.File]::ReadAllText($p)).Trim()
    if ($target -notmatch '^[\w./\-]+$') { continue }                  # not a link placeholder
    $resolved = Join-Path (Split-Path -Parent $p) $target
    if (Test-Path -LiteralPath $resolved -PathType Leaf) { Copy-Item -LiteralPath $resolved -Destination $p -Force }
}
if ($links) { [void](Invoke-Quiet git (@('-C', $Src, 'update-index', '--assume-unchanged', '--') + @($links))) }

# 4. Apply the DeepSeek Agent patch (idempotent)
if ((Invoke-Quiet git @('-C', $Src, 'apply', '--check', '--reverse', '--ignore-whitespace', $Patch)) -eq 0) {
    Write-Host 'Patch already applied.'
} else {
    Invoke-Native git @('apply', '--ignore-whitespace', '--whitespace=nowarn', $Patch) $Src
    Write-Host 'Patch applied.'
}

# 5. Install + build + package (channel "prod" = branded config; unsigned local build)
$env:OPENCODE_CHANNEL = 'prod'
$env:OPENCODE_UNSIGNED = 'true'
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
Invoke-Native $bun @('install') $Src
$desktopPkg = Join-Path $Src 'packages\desktop'
Invoke-Native $bun @('run', 'build') $desktopPkg
$unpacked = Join-Path $desktopPkg 'dist\win-unpacked'
if (Test-Path -LiteralPath $unpacked) { Remove-Item -LiteralPath $unpacked -Recurse -Force }
Invoke-Native $bun @('x', 'electron-builder', '--win', 'dir', '--config', 'electron-builder.config.ts') $desktopPkg

# 6. Install the unpacked app into desktop\app (stop a running copy first)
Get-Process -Name 'DeepSeek Agent' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($AppDir, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force
Start-Sleep -Milliseconds 500
if (Test-Path -LiteralPath $AppDir) { Remove-Item -LiteralPath $AppDir -Recurse -Force }
Copy-Item -LiteralPath $unpacked -Destination $AppDir -Recurse
$exe = Join-Path $AppDir 'DeepSeek Agent.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw "Build finished but '$exe' was not produced." }
Write-Host "Desktop app ready: $exe"
