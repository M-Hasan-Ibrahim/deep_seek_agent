#Requires -Version 5.1
<#
.SYNOPSIS
  DeepSeek Agent automated test suite (MOCKED API - no real DeepSeek requests, fake keys only).

  Everything runs in an isolated sandbox:
    * credential target  DeepSeekAgentTest:<random>   (your real default key is never touched)
    * settings/config    %TEMP%\dsa-test-*\home
    * history            %TEMP%\dsa-test-*\data
    * workspace          a folder whose path contains spaces and Unicode characters
  The real engine (OpenCode), the real `deepseek` command (bin\deepseek.exe), the real plugin and
  (unless -SkipDesktop) the real packaged desktop app are exercised against a local mock API.

.PARAMETER SkipDesktop   Skip desktop end-to-end tests.
.PARAMETER Only          Run only test groups whose name matches this regex (e.g. 'A|B').
.PARAMETER KeepSandbox   Do not delete the sandbox afterwards.
#>
param([switch]$SkipDesktop, [string]$Only = '.', [switch]$KeepSandbox)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Off
$Root = Split-Path -Parent $PSScriptRoot
Import-Module (Join-Path $Root 'launcher\DeepSeekAgent.psm1') -Force -DisableNameChecking

# ------------------------------------------------------------------------------------------
# Sandbox
# ------------------------------------------------------------------------------------------
$Sandbox = Join-Path $env:TEMP ('dsa-test-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $Sandbox | Out-Null
# %TEMP% can contain 8.3 short names (e.g. C:\Users\RUNNER~1 on GitHub runners); the launcher
# reports long paths, so the sandbox must use the long form too.
if (-not ('DsaTest.LongPath' -as [type])) {
    Add-Type -Namespace DsaTest -Name LongPath -MemberDefinition '[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern uint GetLongPathName(string s, System.Text.StringBuilder b, uint n);'
}
$longPath = New-Object Text.StringBuilder 1024
if ([DsaTest.LongPath]::GetLongPathName($Sandbox, $longPath, 1024) -gt 0) { $Sandbox = $longPath.ToString() }
$WS = Join-Path $Sandbox "work space ü 测试"
New-Item -ItemType Directory -Force -Path $WS, "$Sandbox\home", "$Sandbox\data", "$Sandbox\outside" | Out-Null
$MockLog = Join-Path $Sandbox 'mock.jsonl'
$env:DEEPSEEK_AGENT_HOME = "$Sandbox\home"
$env:DEEPSEEK_AGENT_CRED_TARGET = 'DeepSeekAgentTest:' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
$env:XDG_DATA_HOME = "$Sandbox\data"
$env:DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL = '1'
Remove-Item Env:DEEPSEEK_API_KEY -ErrorAction SilentlyContinue

$K1 = 'sk-mock-default-1111aaaa'
$K2 = 'sk-mock-default-2222bbbb'
$KT = 'sk-mock-temp-3333cccc'
$KT2 = 'sk-mock-tempb-4444dddd'
$KBAD = 'sk-mock-invalid-5555eeee'
$KNB = 'sk-mock-nobalance-6666ffff'
$KRL = 'sk-mock-ratelimit-7777gggg'
$KERR = 'sk-mock-error-8888hhhh'
$KLEAK = 'sk-mock-leak-9999jjjj'   # deliberately printed by an agent command (see test H2)
$AllKeys = @($K1, $K2, $KT, $KT2)
function MockFp([string]$k) { '{0}...{1}' -f $k.Substring(0, 3), $k.Substring($k.Length - 6) }

$script:results = New-Object System.Collections.Generic.List[object]
function Test-Case {
    param([string]$Group, [string]$Name, [scriptblock]$Body)
    if ($Group -notmatch $Only) { return }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        & $Body
        $script:results.Add([pscustomobject]@{ Group = $Group; Name = $Name; Result = 'PASS'; Detail = ''; Ms = $sw.ElapsedMilliseconds })
        Write-Host "  PASS  [$Group] $Name" -ForegroundColor Green
    } catch {
        $msg = Protect-DsaText ($_.Exception.Message)
        $script:results.Add([pscustomobject]@{ Group = $Group; Name = $Name; Result = 'FAIL'; Detail = $msg; Ms = $sw.ElapsedMilliseconds })
        Write-Host "  FAIL  [$Group] $Name - $msg" -ForegroundColor Red
    }
}
function Assert([bool]$Cond, [string]$Msg) { if (-not $Cond) { throw $Msg } }

# ------------------------------------------------------------------------------------------
# Mock API
# ------------------------------------------------------------------------------------------
$readyFile = Join-Path $Sandbox 'mock.port'
$mock = Start-Process -FilePath node -ArgumentList @("`"$Root\tests\mock\deepseek-mock.mjs`"", '--port', '0', '--log', "`"$MockLog`"", '--ready-file', "`"$readyFile`"") -PassThru -WindowStyle Hidden
for ($i = 0; $i -lt 50 -and -not (Test-Path -LiteralPath $readyFile); $i++) { Start-Sleep -Milliseconds 100 }
$MockPort = [int](Get-Content -LiteralPath $readyFile)
$env:DEEPSEEK_AGENT_BASE_URL = "http://127.0.0.1:$MockPort"
Write-DsaEngineConfig | Out-Null
Write-Host "Sandbox: $Sandbox   mock API: $env:DEEPSEEK_AGENT_BASE_URL" -ForegroundColor DarkGray

function Get-MockEntries { if (Test-Path -LiteralPath $MockLog) { @(Get-Content -LiteralPath $MockLog -Encoding UTF8 | ForEach-Object { $_ | ConvertFrom-Json }) } else { @() } }
function Get-MockSince([int]$n) { @(Get-MockEntries | Select-Object -Skip $n) }
function Get-MockCount { @(Get-MockEntries).Count }

# ------------------------------------------------------------------------------------------
# Running the real `deepseek` command with scripted stdin
# ------------------------------------------------------------------------------------------
$Shim = Join-Path $Root 'bin\deepseek.exe'
function Start-Dsa {
    param([string[]]$Arguments, [string]$Stdin = '', [string]$Cwd = $WS)
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $Shim
    $psi.Arguments = (($Arguments | ForEach-Object { ConvertTo-DsaCommandLineArg $_ }) -join ' ')
    $psi.WorkingDirectory = $Cwd
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $p = [Diagnostics.Process]::Start($psi)
    $out = $p.StandardOutput.ReadToEndAsync()
    $err = $p.StandardError.ReadToEndAsync()
    if ($Stdin) { $p.StandardInput.Write($Stdin) }
    $p.StandardInput.Close()
    return [pscustomobject]@{ Process = $p; Out = $out; Err = $err }
}
function Wait-Dsa {
    param($Run, [int]$TimeoutSec = 180)
    if (-not $Run.Process.WaitForExit($TimeoutSec * 1000)) {
        Stop-ProcessTree $Run.Process.Id
        throw "deepseek did not finish within $TimeoutSec s"
    }
    $Run.Process.WaitForExit()
    return [pscustomobject]@{ ExitCode = $Run.Process.ExitCode; Output = ($Run.Out.Result + "`n" + $Run.Err.Result) }
}
function Invoke-Dsa { param([string[]]$Arguments, [string]$Stdin = '', [string]$Cwd = $WS, [int]$TimeoutSec = 180)
    Wait-Dsa (Start-Dsa -Arguments $Arguments -Stdin $Stdin -Cwd $Cwd) -TimeoutSec $TimeoutSec
}
function Stop-ProcessTree([int]$ProcessId) {
    $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$ProcessId" -ErrorAction SilentlyContinue)
    foreach ($c in $children) { Stop-ProcessTree $c.ProcessId }
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
}
function Get-ChatAuth([object[]]$Entries, [string]$Tag) {
    return , @($Entries | Where-Object { $_.kind -eq 'chat' -and (-not $Tag -or $_.tag -eq $Tag) } | ForEach-Object { $_.auth } | Select-Object -Unique)
}

# ==========================================================================================
Write-Host "`nUnit tests" -ForegroundColor Cyan
Test-Case 'U' 'plugin unit tests (node --test)' {
    $o = & node --test "$Root\tests\plugin.test.mjs" 2>&1 | Out-String
    Assert ($LASTEXITCODE -eq 0) "node --test failed:`n$o"
}
Test-Case 'U' 'command-line quoting round-trips spaces, quotes and Unicode' {
    $inputs = @('plain', 'with space', 'trailing\', 'q"uote', 'C:\dir with space\', 'ü 测试', '', 'a\\"b')
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = (Get-Command node).Source
    $psi.Arguments = '-e "process.stdout.write(Buffer.from(JSON.stringify(process.argv.slice(1))).toString(''base64''))" ' + (($inputs | ForEach-Object { ConvertTo-DsaCommandLineArg $_ }) -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $p = [Diagnostics.Process]::Start($psi); $o = $p.StandardOutput.ReadToEnd(); $p.WaitForExit()
    $back = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($o)) | ConvertFrom-Json
    for ($i = 0; $i -lt $inputs.Count; $i++) { Assert ($back[$i] -ceq $inputs[$i]) "argument $i changed: [$($inputs[$i])] -> [$($back[$i])]" }
}

Write-Host "`nCredential store and validation" -ForegroundColor Cyan
Test-Case 'S' 'Credential Manager write/read/delete round-trip (isolated test target)' {
    Set-DsaDefaultCredential -Key 'sk-mock-roundtrip-0000zzzz' -Label 'RT'
    $c = Get-DsaDefaultCredential
    Assert ($c.Key -eq 'sk-mock-roundtrip-0000zzzz' -and $c.Label -eq 'RT') 'round-trip mismatch'
    Assert (Remove-DsaDefaultCredential) 'delete returned false'
    Assert ($null -eq (Get-DsaDefaultCredential)) 'credential still present after delete'
    Assert (Test-Path -LiteralPath "$Sandbox\home\credential-changed.json") 'change marker not written'
}
Test-Case 'S' 'validation: valid key' { $r = Test-DsaApiKey -Key $K1; Assert $r.Ok "expected ok, got $($r.Kind)" }
Test-Case 'G' 'validation: invalid key -> invalid_key (no retries)' {
    $n = Get-MockCount; $r = Test-DsaApiKey -Key $KBAD
    Assert ($r.Kind -eq 'invalid_key') "kind=$($r.Kind)"
    Assert (@(Get-MockSince $n).Count -eq 1) 'invalid key must not be retried'
}
Test-Case 'G' 'validation: insufficient balance (HTTP 402)' { $r = Test-DsaApiKey -Key $KNB; Assert ($r.Kind -eq 'insufficient_balance') "kind=$($r.Kind)" }
Test-Case 'G' 'validation: zero balance (is_available=false)' { $r = Test-DsaApiKey -Key 'sk-mock-empty-9999iiii'; Assert ($r.Kind -eq 'insufficient_balance') "kind=$($r.Kind)" }
Test-Case 'G' 'validation: rate limit -> bounded retries (3 attempts)' {
    $n = Get-MockCount; $r = Test-DsaApiKey -Key $KRL
    Assert ($r.Kind -eq 'rate_limited') "kind=$($r.Kind)"
    $c = @(Get-MockSince $n).Count
    Assert ($c -eq 3) "expected 3 attempts, got $c"
}
Test-Case 'G' 'validation: server error (HTTP 500) -> server_error' { $r = Test-DsaApiKey -Key $KERR; Assert ($r.Kind -eq 'server_error') "kind=$($r.Kind)" }
Test-Case 'G' 'validation: network failure -> network' {
    $saved = $env:DEEPSEEK_AGENT_BASE_URL
    try { $env:DEEPSEEK_AGENT_BASE_URL = 'http://127.0.0.1:9'; $r = Test-DsaApiKey -Key $K1 -MaxAttempts 1; Assert ($r.Kind -eq 'network') "kind=$($r.Kind)" }
    finally { $env:DEEPSEEK_AGENT_BASE_URL = $saved }
}
Test-Case 'G' 'validation: unsupported model configuration -> invalid_model' { $r = Test-DsaApiKey -Key $K1 -Model 'deepseek-chat-legacy'; Assert ($r.Kind -eq 'invalid_model') "kind=$($r.Kind)" }

# ==========================================================================================
Write-Host "`nTerminal: credentials (A, B, E)" -ForegroundColor Cyan
Test-Case 'A' 'first run without a default key offers setup and exits cleanly' {
    $r = Invoke-Dsa -Arguments @('--default', '--run', '[[scenario:hello]] x') -Stdin "3`n"
    Assert ($r.ExitCode -eq 0) "exit $($r.ExitCode)"
    Assert ($r.Output -match 'No default API key') 'first-run guidance not shown'
}
Test-Case 'A' '--set-default validates, stores the key and starts the agent with it' {
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--set-default', '--run', '[[scenario:hello]][[tag:A1]] hi') -Stdin "$K1`nPersonal API`ny`n"
    Assert ($r.ExitCode -eq 0) "exit $($r.ExitCode): $($r.Output)"
    $c = Get-DsaDefaultCredential
    Assert ($c.Key -eq $K1 -and $c.Label -eq 'Personal API') 'default not stored'
    $auth = Get-ChatAuth (Get-MockSince $n) 'A1'
    Assert ($auth.Count -eq 1 -and $auth[0] -eq (MockFp $K1)) "requests used: $($auth -join ',')"
    Assert ($r.Output -notmatch [regex]::Escape($K1)) 'full key printed to the terminal'
    Assert ($r.Output -match 'Hello from the DeepSeek mock') 'agent response not shown'
}
Test-Case 'A' 'menu option 1 uses the default key; menu shows only label + masked key' {
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--run', '[[scenario:hello]][[tag:A2]] hi') -Stdin "1`n"
    Assert ($r.ExitCode -eq 0) "exit $($r.ExitCode)"
    Assert ($r.Output -match [regex]::Escape('Default API: Personal API (sk-********aaaa)')) 'menu header missing'
    Assert ($r.Output -match [regex]::Escape("Working directory: $WS")) 'working directory (spaces/Unicode) not shown correctly'
    $auth = Get-ChatAuth (Get-MockSince $n) 'A2'
    Assert ($auth.Count -eq 1 -and $auth[0] -eq (MockFp $K1)) "requests used: $($auth -join ',')"
    Assert ($r.Output -notmatch [regex]::Escape($K1)) 'full key printed'
}
Test-Case 'A' 'menu option 4 exits without starting the agent' {
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--run', '[[scenario:hello]][[tag:A3]] hi') -Stdin "4`n"
    Assert ($r.ExitCode -eq 0) "exit $($r.ExitCode)"
    Assert ((Get-ChatAuth (Get-MockSince $n) 'A3').Count -eq 0) 'agent ran although Exit was selected'
}
Test-Case 'B' 'menu option 2: session-only key is used, default unchanged, next session uses default' {
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--run', '[[scenario:hello]][[tag:B1]] hi') -Stdin "2`n$KT`nTemp label`n"
    Assert ($r.ExitCode -eq 0) "exit $($r.ExitCode): $($r.Output)"
    $auth = Get-ChatAuth (Get-MockSince $n) 'B1'
    Assert ($auth.Count -eq 1 -and $auth[0] -eq (MockFp $KT)) "temporary session used: $($auth -join ',')"
    Assert ((Get-DsaDefaultCredential).Key -eq $K1) 'default key was changed by a temporary session'
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--default', '--run', '[[scenario:hello]][[tag:B2]] hi')
    $auth = Get-ChatAuth (Get-MockSince $n) 'B2'
    Assert ($auth.Count -eq 1 -and $auth[0] -eq (MockFp $K1)) "following session used: $($auth -join ',')"
}
Test-Case 'B' '--temporary --label works and is not persisted' {
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--temporary', '--label', 'CI key', '--run', '[[scenario:hello]][[tag:B3]] hi') -Stdin "$KT2`n"
    Assert ($r.ExitCode -eq 0) "exit $($r.ExitCode)"
    Assert ($r.Output -match 'CI key') 'label not shown'
    $auth = Get-ChatAuth (Get-MockSince $n) 'B3'
    Assert ($auth.Count -eq 1 -and $auth[0] -eq (MockFp $KT2)) "used: $($auth -join ',')"
    Assert ((Get-DsaDefaultCredential).Key -eq $K1) 'default changed'
}
Test-Case 'G' 'invalid temporary key is rejected by validation (user declines to continue)' {
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--temporary', '--run', '[[scenario:hello]][[tag:G1]] hi') -Stdin "$KBAD`nbad`nn`n"
    Assert ($r.Output -match 'invalid or was revoked') "no clear invalid-key message: $($r.Output)"
    Assert ((Get-ChatAuth (Get-MockSince $n) 'G1').Count -eq 0) 'agent started with a rejected key'
}
Test-Case 'G' 'insufficient balance is reported clearly' {
    $r = Invoke-Dsa -Arguments @('--temporary', '--run', '[[scenario:hello]] hi') -Stdin "$KNB`nnb`nn`n"
    Assert ($r.Output -match 'insufficient balance') "message: $($r.Output)"
}
Test-Case 'G' 'invalid key used anyway: engine reports the 401 and does not retry it' {
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--temporary', '--run', '[[scenario:hello]][[tag:G2]] hi') -Stdin "$KBAD`nbad`ny`n" -TimeoutSec 120
    $rej = @(Get-MockSince $n | Where-Object { $_.kind -eq 'rejected' -and $_.path -eq '/chat/completions' })
    Assert ($rej.Count -ge 1 -and $rej.Count -le 2) "unexpected number of chat attempts with an invalid key: $($rej.Count)"
    Assert ($r.Output -match 'Authentication|api key|401') "no authentication error shown: $($r.Output)"
}
Test-Case 'G' 'rate limit during a session: bounded retries (<= 6 requests)' {
    $n = Get-MockCount
    $run = Start-Dsa -Arguments @('--temporary', '--run', '[[scenario:hello]][[tag:G3]] hi') -Stdin "$KRL`nrl`ny`n"
    $done = $run.Process.WaitForExit(150000)
    if (-not $done) { Stop-ProcessTree $run.Process.Id }
    $rej = @(Get-MockSince $n | Where-Object { $_.kind -eq 'rejected' -and $_.path -eq '/chat/completions' -and $_.title -eq $false })
    Assert ($rej.Count -ge 2 -and $rej.Count -le 6) "agent request attempts under rate limiting: $($rej.Count) (engine limit: 1 + 5 retries)"
}
Test-Case 'E' 'change default while sessions run: running sessions keep their key, new sessions use the new default' {
    $n = Get-MockCount
    $runDefault = Start-Dsa -Arguments @('--default', '--mode', 'trusted', '--run', '[[scenario:wait]][[tag:E-old]] go')
    $runTemp = Start-Dsa -Arguments @('--temporary', '--mode', 'trusted', '--run', '[[scenario:wait]][[tag:E-temp]] go') -Stdin "$KT`nt`n"
    Start-Sleep -Seconds 4
    $r = Invoke-Dsa -Arguments @('--set-default', '--run', '[[scenario:hello]][[tag:E-new]] hi') -Stdin "$K2`nWork API`ny`n"
    Assert ($r.ExitCode -eq 0) "set-default exit $($r.ExitCode)"
    [void](Wait-Dsa $runDefault); [void](Wait-Dsa $runTemp)
    $e = Get-MockSince $n
    $old = Get-ChatAuth $e 'E-old'; $tmp = Get-ChatAuth $e 'E-temp'; $new = Get-ChatAuth $e 'E-new'
    Assert (@($e | Where-Object { $_.tag -eq 'E-old' -and $_.step -ge 1 }).Count -ge 1) 'running default session did not make a request after the change'
    Assert ($old.Count -eq 1 -and $old[0] -eq (MockFp $K1)) "running default session switched credentials: $($old -join ',')"
    Assert ($tmp.Count -eq 1 -and $tmp[0] -eq (MockFp $KT)) "temporary session affected: $($tmp -join ',')"
    Assert ($new.Count -eq 1 -and $new[0] -eq (MockFp $K2)) "new session did not use the new default: $($new -join ',')"
    $n = Get-MockCount
    [void](Invoke-Dsa -Arguments @('--default', '--run', '[[scenario:hello]][[tag:E-after]] hi'))
    $after = Get-ChatAuth (Get-MockSince $n) 'E-after'
    Assert ($after[0] -eq (MockFp $K2)) 'subsequent terminal session does not use the new default'
}
Test-Case 'E' 'declining confirmation keeps the old default' {
    [void](Invoke-Dsa -Arguments @('--set-default', '--run', 'x') -Stdin "$KT2`nNope`nn`n")
    Assert ((Get-DsaDefaultCredential).Key -eq $K2) 'default changed without confirmation'
}
Test-Case 'E' 'invalid new default is never stored' {
    [void](Invoke-Dsa -Arguments @('--set-default', '--run', 'x') -Stdin "$KBAD`nBad`n")
    Assert ((Get-DsaDefaultCredential).Key -eq $K2) 'invalid key replaced the default'
}

# ==========================================================================================
Write-Host "`nTerminal: concurrency, agent functionality, errors, security (D, F, G, H)" -ForegroundColor Cyan
Test-Case 'D' 'two simultaneous terminal sessions with different keys never mix credentials' {
    $n = Get-MockCount
    $a = Start-Dsa -Arguments @('--default', '--mode', 'trusted', '--run', '[[scenario:wait]][[tag:D-a]] go')
    $b = Start-Dsa -Arguments @('--temporary', '--mode', 'trusted', '--run', '[[scenario:wait]][[tag:D-b]] go') -Stdin "$KT2`nb`n"
    [void](Wait-Dsa $a); [void](Wait-Dsa $b)
    $e = Get-MockSince $n
    $ta = Get-ChatAuth $e 'D-a'; $tb = Get-ChatAuth $e 'D-b'
    Assert ($ta.Count -eq 1 -and $ta[0] -eq (MockFp $K2)) "session A used: $($ta -join ',')"
    Assert ($tb.Count -eq 1 -and $tb[0] -eq (MockFp $KT2)) "session B used: $($tb -join ',')"
    $overlap = @($e | Where-Object { $_.tag -in 'D-a', 'D-b' -and $_.step -eq 1 }).Count
    Assert ($overlap -ge 2) 'sessions did not both complete their tool step'
}
Test-Case 'F' 'agent creates an app, multiple files, edits, runs commands and tests, fixes a bug, shows a diff' {
    Push-Location $WS; try { & git init -q 2>$null; & git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init 2>$null } finally { Pop-Location }
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--default', '--mode', 'trusted', '--run', "[[scenario:app]][[workspace:$WS]] build the calculator app") -TimeoutSec 240
    Assert ($r.ExitCode -eq 0) "exit $($r.ExitCode): $($r.Output)"
    foreach ($f in 'calc.js', 'calc.test.js', 'README.md') { Assert (Test-Path -LiteralPath (Join-Path $WS $f)) "$f not created. Output: $($r.Output)" }
    $calc = Get-Content -LiteralPath (Join-Path $WS 'calc.js') -Raw
    Assert ($calc -match 'return a \+ b' -and $calc -notmatch 'a - b') 'bug not fixed in calc.js'
    $outputs = (@(Get-MockSince $n | Where-Object { $_.kind -eq 'chat' -and -not $_.title } | Select-Object -Last 1).toolOutputs) -join "`n"
    Assert ($outputs -match 'AssertionError') 'first (failing) test run output not captured'
    Assert ($outputs -match 'ALL TESTS PASSED') 'passing test output not captured'
    Assert ($outputs -match '\+  return a \+ b' -and $outputs -match '-  return a - b') "diff of the fix not shown: $outputs"
    $real = & node (Join-Path $WS 'calc.test.js') 2>&1 | Out-String
    Assert ($real -match 'ALL TESTS PASSED') 'files on disk do not pass the tests'
}
Test-Case 'G' 'failed command is reported with its exit code' {
    $n = Get-MockCount
    [void](Invoke-Dsa -Arguments @('--default', '--mode', 'trusted', '--run', '[[scenario:failcmd]][[tag:G4]] go'))
    $last = @(Get-MockSince $n | Where-Object { $_.tag -eq 'G4' -and $_.step -eq 1 })
    Assert ($last.Count -ge 1) 'model never received the tool result'
    $out = ($last[0].toolOutputs -join "`n")
    # Windows PowerShell reports a failed native command as exit code 1.
    Assert ($out -match 'exited with code [1-9]') "failure/exit code not reported to the model: $out"
}
Test-Case 'G' 'positional directory argument with spaces and Unicode' {
    $other = Join-Path $Sandbox 'другая папка with space'
    New-Item -ItemType Directory -Force -Path $other | Out-Null
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--default', '--run', '[[scenario:hello]][[tag:G5]] hi', $other) -Cwd $Sandbox
    Assert ($r.ExitCode -eq 0) "exit $($r.ExitCode): $($r.Output)"
    Assert ($r.Output -match [regex]::Escape($other)) 'directory not used'
}
Test-Case 'G' 'unknown options and missing directories fail with a clear message' {
    $r = Invoke-Dsa -Arguments @('--nope'); Assert ($r.ExitCode -ne 0 -and $r.Output -match 'Unknown option') 'bad option accepted'
    $r = Invoke-Dsa -Arguments @('--default', 'Z:\does\not\exist'); Assert ($r.ExitCode -ne 0 -and $r.Output -match 'Directory not found') 'bad directory accepted'
}
Test-Case 'G' 'unexpected engine termination: launcher returns, no orphaned engine process' {
    $run = Start-Dsa -Arguments @('--default', '--mode', 'trusted', '--run', '[[scenario:slow]][[tag:G6]] go')
    $engine = $null
    for ($i = 0; $i -lt 100 -and -not $engine; $i++) {
        Start-Sleep -Milliseconds 300
        $engine = Get-CimInstance Win32_Process -Filter "Name='opencode.exe'" | Where-Object { $_.CommandLine -match 'G6' } | Select-Object -First 1
    }
    Assert ($null -ne $engine) 'engine process not found'
    Start-Sleep -Seconds 3
    Stop-Process -Id $engine.ProcessId -Force
    Assert ($run.Process.WaitForExit(20000)) 'launcher did not exit after the engine was killed'
    Assert ($run.Process.ExitCode -ne 0) 'launcher reported success after engine crash'
    Start-Sleep -Seconds 1
    $left = @(Get-CimInstance Win32_Process -Filter "Name='opencode.exe'" | Where-Object { $_.CommandLine -match 'G6' })
    Assert ($left.Count -eq 0) 'engine process still running'
    # Note: a command the agent was running at that moment may survive a hard kill; clean it up.
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'Start-Sleep -Seconds 60' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
Test-Case 'H' 'agent-executed commands do not inherit any credential variable' {
    $n = Get-MockCount
    [void](Invoke-Dsa -Arguments @('--default', '--mode', 'trusted', '--run', '[[scenario:envleak]][[tag:H1]] go'))
    $res = @(Get-MockSince $n | Where-Object { $_.tag -eq 'H1' -and $_.step -eq 1 })
    Assert ($res.Count -ge 1) 'tool result not received'
    $dump = $res[0].toolOutputs -join "`n"
    Assert ($dump -match 'ENVDUMP-END') "command did not run: $dump"
    foreach ($k in $AllKeys) { Assert ($dump -notmatch [regex]::Escape($k)) 'a key leaked into the command environment' }
    Assert ($dump -match 'DEEPSEEK_AGENT_KEY_HANDOFF=\[\]' -or $dump -notmatch 'DEEPSEEK_AGENT_KEY_HANDOFF') 'hand-off variable not blank'
}
Test-Case 'H' 'tool output containing the key is redacted before it is sent to the model' {
    [IO.File]::WriteAllText((Join-Path $WS 'leak.txt'), "token=$KLEAK`n")
    $n = Get-MockCount
    [void](Invoke-Dsa -Arguments @('--temporary', '--mode', 'trusted', '--run', '[[scenario:leakfile]][[tag:H2]] go') -Stdin "$KLEAK`nleak`n")
    $res = @(Get-MockSince $n | Where-Object { $_.tag -eq 'H2' -and $_.step -eq 1 })
    Assert ($res.Count -ge 1) 'tool result not received'
    $o = $res[0].toolOutputs -join "`n"
    Assert ($o -notmatch [regex]::Escape($KLEAK)) 'key reached the model'
    Assert ($o -match 'REDACTED') "no redaction marker: $o"
    Remove-Item -LiteralPath (Join-Path $WS 'leak.txt')
}
Test-Case 'H' 'keys are not visible in process command lines' {
    $run = Start-Dsa -Arguments @('--temporary', '--mode', 'trusted', '--run', '[[scenario:wait]][[tag:H3]] go') -Stdin "$KT`nt`n"
    Start-Sleep -Seconds 5
    $procs = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine })
    [void](Wait-Dsa $run)
    foreach ($k in $AllKeys) {
        $hits = @($procs | Where-Object { $_.CommandLine.Contains($k) })
        Assert ($hits.Count -eq 0) ("key visible in command line of " + (($hits | ForEach-Object { $_.Name }) -join ','))
    }
}
Test-Case 'H' 'permission rules are enforced (approval mode: writes outside the workspace are not performed; read-only: no edits)' {
    $target = Join-Path $Sandbox 'outside\blocked.txt'
    $r = Invoke-Dsa -Arguments @('--default', '--mode', 'approval', '--run', "[[scenario:outside:$target]][[tag:H4]] go")
    Assert (-not (Test-Path -LiteralPath $target)) 'file outside the workspace was written without approval'
    Assert ($r.Output -match 'permission requested|auto-rejecting|rejected') "no permission prompt recorded: $($r.Output)"
    $ro = Join-Path $Sandbox 'ro-ws'; New-Item -ItemType Directory -Force -Path $ro | Out-Null
    [void](Invoke-Dsa -Arguments @('--default', '--plan', '--run', "[[scenario:app]][[workspace:$ro]] build") -Cwd $ro)
    Assert (-not (Test-Path -LiteralPath (Join-Path $ro 'calc.js'))) 'read-only mode allowed a file write'
}
Test-Case 'H' 'terminal engine does not listen on the network' {
    $run = Start-Dsa -Arguments @('--default', '--mode', 'trusted', '--run', '[[scenario:wait]][[tag:H5]] go')
    Start-Sleep -Seconds 5
    $engines = @(Get-CimInstance Win32_Process -Filter "Name='opencode.exe'" | Where-Object { $_.CommandLine -match 'H5' })
    $listen = @()
    foreach ($e in $engines) { $listen += @(Get-NetTCPConnection -State Listen -OwningProcess $e.ProcessId -ErrorAction SilentlyContinue) }
    [void](Wait-Dsa $run)
    $public = @($listen | Where-Object { $_.LocalAddress -notin '127.0.0.1', '::1' })
    Assert ($public.Count -eq 0) "listening on non-loopback: $(($public | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }) -join ', ')"
}

# ==========================================================================================
Write-Host "`nSession history (J, terminal)" -ForegroundColor Cyan
Test-Case 'J' 'conversations persist and can be resumed by id with the selected key' {
    $engine = Get-DsaEnginePath
    $envs = Get-DsaEngineEnvironment
    foreach ($kv in $envs.GetEnumerator()) { Set-Item -Path "Env:$($kv.Key)" -Value $kv.Value }
    Push-Location -LiteralPath $WS
    try {
        $list = & $engine session list --format json 2>$null | Out-String
    } finally { Pop-Location; foreach ($kv in $envs.GetEnumerator()) { Remove-Item -Path "Env:$($kv.Key)" -ErrorAction SilentlyContinue } }
    $parsed = $list | ConvertFrom-Json
    $sessions = @($parsed | ForEach-Object { $_ })
    Assert ($sessions.Count -ge 5) "expected stored sessions, found $($sessions.Count)"
    $id = $sessions[0].id
    $n = Get-MockCount
    $r = Invoke-Dsa -Arguments @('--temporary', '--session', $id, '--run', '[[scenario:hello]][[tag:J1]] resumed') -Stdin "$KT2`nresume`n"
    Assert ($r.ExitCode -eq 0) "exit $($r.ExitCode): $($r.Output)"
    $auth = Get-ChatAuth (Get-MockSince $n) 'J1'
    Assert ($auth.Count -eq 1 -and $auth[0] -eq (MockFp $KT2)) "resumed session used: $($auth -join ',')"
    $script:ResumedSession = $id
}

# ==========================================================================================
if (-not $SkipDesktop -and ('C|D|E|H|J|A' -match $Only -or $Only -eq '.')) {
    Write-Host "`nDesktop app end-to-end (A, C, D, E, G, H, J)" -ForegroundColor Cyan
    $desktopExe = Get-DsaDesktopExe
    if (-not (Test-Path -LiteralPath $desktopExe)) {
        $script:results.Add([pscustomobject]@{ Group = 'DESKTOP'; Name = 'desktop app present'; Result = 'FAIL'; Detail = "missing $desktopExe"; Ms = 0 })
    } elseif (Get-Process -Name 'DeepSeek Agent' -ErrorAction SilentlyContinue) {
        $script:results.Add([pscustomobject]@{ Group = 'DESKTOP'; Name = 'desktop e2e'; Result = 'SKIP'; Detail = 'DeepSeek Agent desktop is already running; close it and re-run'; Ms = 0 })
        Write-Host '  SKIP  desktop tests: the desktop app is already running' -ForegroundColor Yellow
    } else {
        $env:DSA_TEST_DESKTOP_EXE = $desktopExe
        $env:DSA_TEST_MOCK_LOG = $MockLog
        $env:DSA_TEST_WS = $WS
        $env:DSA_TEST_SHIM = $Shim
        $env:DSA_TEST_KEYS = (@{ K1 = $K1; K2 = $K2; KT = $KT; KT2 = $KT2; KBAD = $KBAD } | ConvertTo-Json -Compress)
        $env:DSA_TEST_RESUMED = $script:ResumedSession
        $json = & node "$Root\tests\desktop-e2e.mjs" 2>&1 | ForEach-Object { "$_" }
        $resultLine = $json | Where-Object { $_.StartsWith('RESULTS ') } | Select-Object -Last 1
        $json | Where-Object { -not $_.StartsWith('RESULTS ') } | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray }
        if ($resultLine) {
            foreach ($r in ($resultLine.Substring(8) | ConvertFrom-Json)) {
                $script:results.Add([pscustomobject]@{ Group = $r.group; Name = $r.name; Result = $r.result; Detail = (Protect-DsaText $r.detail); Ms = $r.ms })
                $color = if ($r.result -eq 'PASS') { 'Green' } else { 'Red' }
                Write-Host ("  {0}  [{1}] {2}{3}" -f $r.result, $r.group, $r.name, $(if ($r.detail) { " - $(Protect-DsaText $r.detail)" } else { '' })) -ForegroundColor $color
            }
        } else {
            $script:results.Add([pscustomobject]@{ Group = 'DESKTOP'; Name = 'desktop e2e harness'; Result = 'FAIL'; Detail = ($json | Select-Object -Last 5) -join ' | '; Ms = 0 })
        }
    }
}

# ==========================================================================================
Write-Host "`nFinal secret scan" -ForegroundColor Cyan
Test-Case 'H' 'stored final tool results are redacted (live-output event log is a documented limitation)' {
    $db = Join-Path $Sandbox 'data\opencode\opencode.db'
    $q = "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});" +
         "const k=process.argv[2];const parts=db.prepare('select count(*) c from part where instr(CAST(data AS TEXT),?)>0').get(k).c;" +
         "const ev=db.prepare('select count(*) c from event where instr(CAST(data AS TEXT),?)>0').get(k).c;console.log(parts+' '+ev)"
    $res = (& node --no-warnings -e $q -- $db $KLEAK 2>$null | Select-Object -Last 1) -split ' '
    Assert ($res[0] -eq '0') "final stored tool results contain the key ($($res[0]) parts)"
    Write-Host "        info: live-output events containing the deliberately printed key: $($res[1]) (known limitation, see docs/SECURITY.md)" -ForegroundColor DarkGray
}
Test-Case 'H' 'no key appears in any log, config, database or history file' {
    $scan = @("$Sandbox\home", "$Sandbox\data", (Join-Path $env:APPDATA 'local.deepseekagent.desktop'))
    $hits = @()
    foreach ($dir in $scan) {
        if (-not (Test-Path -LiteralPath $dir)) { continue }
        foreach ($f in Get-ChildItem -LiteralPath $dir -Recurse -File -ErrorAction SilentlyContinue) {
            if ($f.Length -gt 200MB) { continue }
            try { $bytes = [IO.File]::ReadAllBytes($f.FullName) } catch { continue }
            $text = [Text.Encoding]::UTF8.GetString($bytes) + [Text.Encoding]::Unicode.GetString($bytes)
            foreach ($k in $AllKeys) { if ($text.Contains($k)) { $hits += "$($f.FullName) contains $(Get-DsaFingerprint $k)" } }
        }
    }
    Assert ($hits.Count -eq 0) ($hits -join '; ')
}
Test-Case 'H' 'no key in the repository working tree' {
    $o = & git -C $Root grep -n -I -E 'sk-[0-9a-f]{32}' -- . ':!tests' 2>$null
    Assert (-not $o) "possible real key committed: $o"
}

# ------------------------------------------------------------------------------------------
try { Stop-Process -Id $mock.Id -Force -ErrorAction SilentlyContinue } catch { }
try { [void](Remove-DsaDefaultCredential) } catch { }
if (-not $KeepSandbox) { Remove-Item -LiteralPath $Sandbox -Recurse -Force -ErrorAction SilentlyContinue }

$pass = @($script:results | Where-Object Result -eq 'PASS').Count
$fail = @($script:results | Where-Object Result -eq 'FAIL').Count
$skip = @($script:results | Where-Object Result -eq 'SKIP').Count
Write-Host ''
Write-Host ("Mocked test suite: {0} passed, {1} failed, {2} skipped (no real DeepSeek API calls were made)" -f $pass, $fail, $skip) -ForegroundColor $(if ($fail) { 'Red' } else { 'Green' })
$script:results | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Root 'tests\last-results.json') -Encoding UTF8
exit ([int]($fail -gt 0))
