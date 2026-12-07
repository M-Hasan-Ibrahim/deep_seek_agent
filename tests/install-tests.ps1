#Requires -Version 5.1
<#
.SYNOPSIS
  TEST I - installation tests. Runs the REAL installer for the current user (this is the actual
  installation): clean config, repeated install, command registration, shortcuts, launch from a
  "new" PowerShell, repair. Desktop is not rebuilt here (it must already exist in desktop\app).
#>
$ErrorActionPreference = 'Stop'
Set-StrictMode -Off
$Root = Split-Path -Parent $PSScriptRoot
Import-Module (Join-Path $Root 'launcher\DeepSeekAgent.psm1') -Force -DisableNameChecking
$results = New-Object System.Collections.Generic.List[object]
function Test-Case([string]$Name, [scriptblock]$Body) {
    try { & $Body; $results.Add([pscustomobject]@{ Group = 'I'; Name = $Name; Result = 'PASS'; Detail = '' }); Write-Host "  PASS  [I] $Name" -ForegroundColor Green }
    catch { $results.Add([pscustomobject]@{ Group = 'I'; Name = $Name; Result = 'FAIL'; Detail = $_.Exception.Message }); Write-Host "  FAIL  [I] $Name - $($_.Exception.Message)" -ForegroundColor Red }
}
function Assert([bool]$c, [string]$m) { if (-not $c) { throw $m } }
function Get-UserPathEntries {
    $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    try { @(([string]$k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')) -split ';' | Where-Object { $_ }) } finally { $k.Close() }
}
$bin = Join-Path $Root 'bin'
$install = Join-Path $Root 'scripts\install.ps1'
$userPathBefore = Get-UserPathEntries

Test-Case 'installation from a clean configuration directory' {
    $tmpHome = Join-Path $env:TEMP ('dsa-clean-' + [Guid]::NewGuid().ToString('N').Substring(0, 6))
    $env:DEEPSEEK_AGENT_HOME = $tmpHome
    try {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $install -NoShortcuts *> (Join-Path $env:TEMP 'dsa-install-clean.log')
        Assert (Test-Path -LiteralPath (Join-Path $tmpHome 'settings.json')) 'settings.json not created'
        $cfg = Get-Content -LiteralPath (Join-Path $tmpHome 'opencode.json') -Raw | ConvertFrom-Json
        Assert ($cfg.provider.deepseek.options.apiKey -like 'dsa-placeholder*') 'engine config missing placeholder key'
        Assert ($cfg.provider.deepseek.options.baseURL -eq 'https://api.deepseek.com') 'wrong base URL in production config'
    } finally { Remove-Item Env:DEEPSEEK_AGENT_HOME; Remove-Item -LiteralPath $tmpHome -Recurse -Force -ErrorAction SilentlyContinue }
}

Test-Case 'install (real user installation)' {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $install *> (Join-Path $env:TEMP 'dsa-install-1.log')
    Assert ($LASTEXITCODE -eq 0) "installer exit $LASTEXITCODE (see %TEMP%\dsa-install-1.log)"
}

Test-Case 'repeated installation is idempotent (no duplicate PATH entries or shortcuts, settings kept)' {
    $settingsBefore = Get-Content -LiteralPath (Join-Path (Get-DsaHome) 'settings.json') -Raw
    & powershell -NoProfile -ExecutionPolicy Bypass -File $install *> (Join-Path $env:TEMP 'dsa-install-2.log')
    Assert ($LASTEXITCODE -eq 0) "second install exit $LASTEXITCODE"
    $entries = @(Get-UserPathEntries | Where-Object { $_.TrimEnd('\') -ieq $bin.TrimEnd('\') })
    Assert ($entries.Count -eq 1) "bin appears $($entries.Count) times on the user PATH"
    $other = @(Get-UserPathEntries | Where-Object { $_.TrimEnd('\') -ine $bin.TrimEnd('\') })
    $otherBefore = @($userPathBefore | Where-Object { $_.TrimEnd('\') -ine $bin.TrimEnd('\') })
    Assert (($other -join ';') -eq ($otherBefore -join ';')) 'unrelated PATH entries were modified'
    $lnks = @(Get-ChildItem -LiteralPath ([Environment]::GetFolderPath('Programs')), ([Environment]::GetFolderPath('Desktop')) -Filter 'DeepSeek Agent*.lnk')
    Assert ($lnks.Count -eq 2) "expected 2 shortcuts, found $($lnks.Count)"
    Assert ((Get-Content -LiteralPath (Join-Path (Get-DsaHome) 'settings.json') -Raw) -eq $settingsBefore) 'settings changed by reinstall'
}

Test-Case 'Start menu and desktop shortcuts point to the desktop app' {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($dir in [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop')) {
        $s = $shell.CreateShortcut((Join-Path $dir 'DeepSeek Agent.lnk'))
        Assert ($s.TargetPath -ieq (Get-DsaDesktopExe)) "shortcut in $dir targets '$($s.TargetPath)'"
        Assert (Test-Path -LiteralPath $s.TargetPath) 'shortcut target missing'
    }
}

Test-Case 'deepseek works in a NEW PowerShell session from any directory (PATH from registry)' {
    $cmd = '$env:Path = [Environment]::GetEnvironmentVariable(''Path'',''Machine'') + '';'' + [Environment]::GetEnvironmentVariable(''Path'',''User''); Set-Location $env:TEMP; (Get-Command deepseek).Source; deepseek --version'
    $out = & powershell -NoProfile -Command $cmd 2>&1 | Out-String
    Assert ($out -match [regex]::Escape((Join-Path $bin 'deepseek.exe'))) "deepseek not resolved from PATH: $out"
    Assert ($out -match 'DeepSeek Agent\s+\d' -and $out -match 'OpenCode engine 1\.19\.6') "unexpected --version output: $out"
}

Test-Case 'deepseek --help and --doctor work' {
    $h = & (Join-Path $bin 'deepseek.exe') --help | Out-String
    Assert ($h -match '--temporary' -and $h -match '--set-default') 'help incomplete'
    $d = & (Join-Path $bin 'deepseek.exe') --doctor | Out-String
    Assert ($d -match 'Agent engine' -and $d -notmatch 'sk-[A-Za-z0-9]{16,}') 'doctor output wrong or leaks a key'
}

Test-Case 'repair restores a deleted command shim and engine config' {
    Remove-Item -LiteralPath (Join-Path $bin 'deepseek.exe') -Force
    Remove-Item -LiteralPath (Get-DsaEngineConfigPath) -Force
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\repair.ps1') *> (Join-Path $env:TEMP 'dsa-repair.log')
    Assert (Test-Path -LiteralPath (Join-Path $bin 'deepseek.exe')) 'shim not restored'
    Assert (Test-Path -LiteralPath (Get-DsaEngineConfigPath)) 'engine config not restored'
}

Test-Case 'desktop app starts standalone from its shortcut target and stops cleanly' {
    Assert (-not (Get-Process -Name 'DeepSeek Agent' -ErrorAction SilentlyContinue)) 'desktop already running; close it first'
    $p = Start-Process -FilePath (Get-DsaDesktopExe) -PassThru
    $ok = $false
    for ($i = 0; $i -lt 60 -and -not $ok; $i++) {
        Start-Sleep -Milliseconds 500
        $ok = @(Get-Process -Name 'DeepSeek Agent' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Count -gt 0
    }
    Assert $ok 'no desktop window appeared'
    Start-Sleep -Seconds 4
    # Graceful close (WM_CLOSE to the window). taskkill prints errors for the windowless helper
    # processes, which is expected; they exit with the main process.
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    & taskkill /IM "DeepSeek Agent.exe" *> $null
    $ErrorActionPreference = $old
    for ($i = 0; $i -lt 30 -and (Get-Process -Name 'DeepSeek Agent' -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
    $left = @(Get-Process -Name 'DeepSeek Agent' -ErrorAction SilentlyContinue)
    if ($left) { $left | Stop-Process -Force }
    Assert ($left.Count -eq 0) 'desktop processes remained after closing'
}

$pass = @($results | Where-Object Result -eq 'PASS').Count
$fail = @($results | Where-Object Result -eq 'FAIL').Count
Write-Host ("Installation tests: {0} passed, {1} failed" -f $pass, $fail) -ForegroundColor $(if ($fail) { 'Red' } else { 'Green' })
$results | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Root 'tests\last-install-results.json') -Encoding UTF8
exit ([int]($fail -gt 0))
