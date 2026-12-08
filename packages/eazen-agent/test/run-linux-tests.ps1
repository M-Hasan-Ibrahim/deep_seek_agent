#Requires -Version 5.1
<#
.SYNOPSIS
  Runs the Eazen Agent Linux end-to-end suite in Docker containers built from official images.
  Mocked DeepSeek API and fake keys only. Results: packages/eazen-agent/test/out/results-*.json
.PARAMETER Distros   Subset of: kali, ubuntu, debian, fedora, arch, kali-arm64
#>
param([string[]]$Distros = @('kali', 'ubuntu', 'debian', 'fedora', 'arch'))

$ErrorActionPreference = 'Stop'
Set-StrictMode -Off
$Pkg = Split-Path -Parent $PSScriptRoot
$Repo = Split-Path -Parent (Split-Path -Parent $Pkg)
$Out = Join-Path $PSScriptRoot 'out'
$PackDir = Join-Path $Out 'pkg'
$Images = @{
    'kali'       = @{ base = 'kalilinux/kali-rolling'; platform = 'linux/amd64' }
    'ubuntu'     = @{ base = 'ubuntu:24.04'; platform = 'linux/amd64' }
    'debian'     = @{ base = 'debian:12'; platform = 'linux/amd64' }
    'fedora'     = @{ base = 'fedora:latest'; platform = 'linux/amd64' }
    'arch'       = @{ base = 'archlinux:latest'; platform = 'linux/amd64' }
    'kali-arm64' = @{ base = 'kalilinux/kali-rolling'; platform = 'linux/arm64' }
}

function Invoke-Native([string]$File, [string[]]$Arguments) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { & $File @Arguments 2>&1 | ForEach-Object { "$_" }; return $LASTEXITCODE } finally { $ErrorActionPreference = $old }
}

# 1. Pack the real tarball (what users download) and an "upgrade" copy with a higher version.
Remove-Item -Recurse -Force $Out -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $PackDir | Out-Null
Push-Location $Pkg
try { Invoke-Native npm.cmd @('pack', '--pack-destination', $PackDir) | Select-Object -Last 3 } finally { Pop-Location }
$tgz = Get-ChildItem $PackDir -Filter 'eazen-agent-*.tgz' | Select-Object -First 1
$up = Join-Path $env:TEMP ('eazen-upgrade-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
New-Item -ItemType Directory -Force -Path $up | Out-Null
foreach ($item in 'bin', 'lib', 'engine', 'completions', 'package.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md') {
    $src = Join-Path $Pkg $item
    if (Test-Path $src) { Copy-Item -Recurse -Path $src -Destination (Join-Path $up $item) }
}
$pj = Get-Content (Join-Path $up 'package.json') -Raw | ConvertFrom-Json
$v = [version]$pj.version
$upVersion = "$($v.Major).$($v.Minor).$($v.Build + 1)"
$pj.version = $upVersion
[IO.File]::WriteAllText((Join-Path $up 'package.json'), ($pj | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding($false)))
Push-Location $up
try {
    # engine/ was synced above; reuse it (the copy has no access to the repository layout)
    Invoke-Native npm.cmd @('pack', '--ignore-scripts', '--pack-destination', $up) | Out-Null
} finally { Pop-Location }
Move-Item (Join-Path $up "eazen-agent-$upVersion.tgz") (Join-Path $PackDir "eazen-agent-$upVersion-upgradetest.tgz")
Remove-Item -Recurse -Force $up

# 2. Run each distribution.
$summary = @()
foreach ($d in $Distros) {
    $img = $Images[$d]
    Write-Host "=== $d ($($img.base), $($img.platform))" -ForegroundColor Cyan
    $tag = "eazen-agent-test:$d"
    $code = Invoke-Native docker @('build', '-q', '--platform', $img.platform, '--build-arg', "BASE=$($img.base)", '-t', $tag, (Join-Path $PSScriptRoot 'linux'))
    $digest = (Invoke-Native docker @('image', 'inspect', $img.base, '--format', '{{index .RepoDigests 0}}') | Select-Object -First 1)
    $os = (Invoke-Native docker @('run', '--rm', '--platform', $img.platform, $tag, 'sh', '-c', '. /etc/os-release; echo $PRETTY_NAME; uname -m; node --version') ) -join ' | '
    Write-Host "    $os  [$digest]"
    # Each distribution has its own npm download cache volume (owned by its test user); the first run
    # is a cold download. Installs always go into fresh, empty prefixes.
    $cache = @('-v', "eazen-agent-npm-cache-${d}:/home/tester/.npm")
    $baseMounts = @('-v', "${PackDir}:/work/pkg:ro")
    $mounts = $cache + @('-v', "${PackDir}:/work/pkg:ro", '-v', "$(Join-Path $Repo 'tests\mock'):/work/mock:ro", '-v', "$(Join-Path $PSScriptRoot 'linux'):/work/test:ro", '-v', "${Out}:/work/out")
    $rc = Invoke-Native docker (@('run', '--rm', '--platform', $img.platform, '-e', "DISTRO=$d") + $mounts + @($tag, 'node', '/work/test/e2e.mjs'))
    $rc | Where-Object { $_ -match '^(PASS|FAIL)|passed,' } | ForEach-Object { Write-Host "    $_" }
    # Root guard: as root without a terminal the agent must refuse to start.
    $root = Invoke-Native docker (@('run', '--rm', '--platform', $img.platform, '--user', 'root', '-e', 'NPM_CONFIG_UPDATE_NOTIFIER=false') + $baseMounts + @($tag, 'sh', '-c', "npm install -g --silent /work/pkg/$($tgz.Name) >/dev/null 2>&1; EAZEN_AGENT_API_KEY=sk-mock-root-0000zzzz eazen-agent --run x </dev/null; echo EXIT=`$?"))
    $rootOk = ($root -join "`n") -match 'Refusing to start as root' -and ($root -join "`n") -match 'EXIT=1'
    Write-Host ("    {0} [root] refuses to start as root without a terminal" -f $(if ($rootOk) { 'PASS' } else { 'FAIL' }))
    $resFile = Join-Path $Out "results-$d.json"
    $res = if (Test-Path $resFile) { @(Get-Content $resFile -Raw | ConvertFrom-Json) } else { @() }
    $res += [pscustomobject]@{ distro = $d; id = 'S'; name = 'refuses to run as root without a terminal'; result = $(if ($rootOk) { 'PASS' } else { 'FAIL' }); detail = ''; ms = 0 }
    $res | ConvertTo-Json -Depth 5 | Set-Content -Encoding UTF8 $resFile
    $summary += [pscustomobject]@{ distro = $d; image = $digest; os = $os; passed = @($res | Where-Object result -eq 'PASS').Count; failed = @($res | Where-Object result -ne 'PASS').Count }
}
$summary | Format-Table -AutoSize | Out-String | Write-Host
$summary | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $Out 'summary.json')
exit ([int](@($summary | Where-Object { $_.failed -gt 0 }).Count -gt 0))
