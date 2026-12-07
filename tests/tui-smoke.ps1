#Requires -Version 5.1
<#
.SYNOPSIS
  Smoke test of the INTERACTIVE terminal UI path (mocked API, fake key, sandboxed).
  Starts the real OpenCode TUI through Start-DsaEngine in a new console window with an initial
  prompt, checks that the request used the right key from the right folder, then closes it.
#>
$ErrorActionPreference = 'Stop'
Set-StrictMode -Off
$Root = Split-Path -Parent $PSScriptRoot
Import-Module (Join-Path $Root 'launcher\DeepSeekAgent.psm1') -Force -DisableNameChecking

$sb = Join-Path $env:TEMP ('dsa-tui-' + [Guid]::NewGuid().ToString('N').Substring(0, 6))
$ws = Join-Path $sb 'tui ws ü'
New-Item -ItemType Directory -Force -Path $ws, "$sb\home", "$sb\data" | Out-Null
$env:DEEPSEEK_AGENT_HOME = "$sb\home"; $env:XDG_DATA_HOME = "$sb\data"
$env:DEEPSEEK_AGENT_CRED_TARGET = 'DeepSeekAgentTuiTest'; $env:DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL = '1'
$log = Join-Path $sb 'mock.jsonl'; $ready = Join-Path $sb 'port'
$mock = Start-Process node -ArgumentList @("`"$Root\tests\mock\deepseek-mock.mjs`"", '--port', '0', '--log', "`"$log`"", '--ready-file', "`"$ready`"") -PassThru -WindowStyle Hidden
for ($i = 0; $i -lt 50 -and -not (Test-Path $ready); $i++) { Start-Sleep -Milliseconds 100 }
$env:DEEPSEEK_AGENT_BASE_URL = "http://127.0.0.1:$(Get-Content $ready)"
Write-DsaEngineConfig | Out-Null

$key = 'sk-mock-tuitest-5678wxyz'
$script = Join-Path $sb 'launch.ps1'
@"
Import-Module '$Root\launcher\DeepSeekAgent.psm1' -DisableNameChecking
Start-DsaEngine -Key '$key' -Label 'TUI test' -Directory '$ws' -Model 'deepseek/deepseek-flash' -EngineArgs @('--prompt', '[[scenario:hello]][[tag:TUI1]] hello from the tui')
"@ | Set-Content -LiteralPath $script -Encoding UTF8
$win = Start-Process powershell -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$script`"") -PassThru
$ok = $false
for ($i = 0; $i -lt 90 -and -not $ok; $i++) {
    Start-Sleep -Seconds 1
    if (Test-Path $log) { $ok = @(Get-Content $log | ConvertFrom-Json | Where-Object { $_.kind -eq 'chat' -and $_.tag -eq 'TUI1' -and -not $_.title }).Count -gt 0 }
}
$entries = @(Get-Content $log -ErrorAction SilentlyContinue | ConvertFrom-Json | Where-Object { $_.tag -eq 'TUI1' })
$engine = Get-CimInstance Win32_Process -Filter "Name='opencode.exe'" | Where-Object { $_.CommandLine -match 'TUI1' } | Select-Object -First 1
$alive = $null -ne $engine
$cmdLineHasKey = $engine -and $engine.CommandLine.Contains($key)
# close the TUI window (and everything in it)
function Stop-Tree([int]$id) { Get-CimInstance Win32_Process -Filter "ParentProcessId=$id" | ForEach-Object { Stop-Tree $_.ProcessId }; Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
Stop-Tree $win.Id
Stop-Process -Id $mock.Id -Force -ErrorAction SilentlyContinue
$auths = @($entries | ForEach-Object { $_.auth } | Select-Object -Unique)
$result = [ordered]@{
    tuiSentPrompt   = $ok
    engineAlive     = $alive
    authUsed        = ($auths -join ',')
    expectedAuth    = ('sk-...' + $key.Substring($key.Length - 6))
    keyInCommandLine = [bool]$cmdLineHasKey
}
$result | Format-List | Out-String | Write-Host
Remove-Item -LiteralPath $sb -Recurse -Force -ErrorAction SilentlyContinue
$pass = $ok -and $alive -and ($result.authUsed -eq $result.expectedAuth) -and -not $cmdLineHasKey
Write-Host ("TUI smoke test: {0}" -f $(if ($pass) { 'PASS' } else { 'FAIL' })) -ForegroundColor $(if ($pass) { 'Green' } else { 'Red' })
exit ([int](-not $pass))
