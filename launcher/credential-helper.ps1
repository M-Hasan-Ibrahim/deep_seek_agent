#Requires -Version 5.1
# DeepSeek Agent - credential/settings helper for the desktop application.
#
# Protocol: powershell -NoProfile -NonInteractive -File credential-helper.ps1 <operation>
#           Request JSON is read from STDIN (keys are never passed as arguments).
#           A single JSON object is written to STDOUT.
# Operations:
#   status        -> { ok, default: { label, fingerprint } | null }
#   get           -> { ok, found, label, key }        (desktop main process only; never logged)
#   test          <- { key?, model? }  (no key = test the default)
#                 -> { ok, kind, message, balance }
#   set           <- { key, label, model? }  validates first; replaces only on success
#   remove        -> { ok, removed }
#   settings-get  -> { ok, settings, models, permissionModes }
#   settings-set  <- { model?, permissionMode?, trustProjectConfig? } -> regenerates engine config
#   doctor        -> { ok, text }
param([Parameter(Position = 0)][string]$Operation = 'status')

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Import-Module (Join-Path $PSScriptRoot 'DeepSeekAgent.psm1') -Force -DisableNameChecking

function Write-Result($obj) { [Console]::Out.Write(($obj | ConvertTo-Json -Depth 8 -Compress)) }

function Read-Request {
    $raw = ''
    try { if ([Console]::IsInputRedirected) { $raw = [Console]::In.ReadToEnd() } } catch { }
    if (-not $raw -or -not $raw.Trim()) { return [pscustomobject]@{} }
    return ($raw | ConvertFrom-Json)
}

function Get-Field($obj, [string]$name) {
    if ($obj -and $obj.PSObject.Properties[$name]) { return $obj.$name }
    return $null
}

try {
    $req = Read-Request
    switch ($Operation) {
        'status' {
            $c = Get-DsaDefaultCredential
            $d = $null
            if ($c) { $d = @{ label = $c.Label; fingerprint = (Get-DsaFingerprint $c.Key) } }
            Write-Result @{ ok = $true; default = $d }
        }
        'get' {
            $c = Get-DsaDefaultCredential
            if ($c) { Write-Result @{ ok = $true; found = $true; label = $c.Label; key = $c.Key } }
            else { Write-Result @{ ok = $true; found = $false } }
        }
        'test' {
            $key = Get-Field $req 'key'
            if (-not $key) {
                $c = Get-DsaDefaultCredential
                if (-not $c) { Write-Result @{ ok = $false; kind = 'missing_key'; message = 'No default API key is configured.' }; break }
                $key = $c.Key
            }
            $model = Get-Field $req 'model'
            if (-not $model) { $model = (Get-DsaSettings).model }
            $r = Test-DsaApiKey -Key $key -Model $model
            Write-Result @{ ok = $r.Ok; kind = $r.Kind; message = $r.Message; balance = $r.Balance }
        }
        'set' {
            $key = [string](Get-Field $req 'key')
            $label = [string](Get-Field $req 'label')
            if (-not $label) { $label = 'Personal API' }
            $label = ($label -replace '[\r\n\t]', ' ').Trim()
            if ($label.Length -gt 60) { $label = $label.Substring(0, 60) }
            $model = Get-Field $req 'model'
            if (-not $model) { $model = (Get-DsaSettings).model }
            $r = Test-DsaApiKey -Key $key -Model $model
            if (-not $r.Ok) {
                Write-Result @{ ok = $false; kind = $r.Kind; message = "Validation failed - the default key was NOT changed. $($r.Message)" }
                break
            }
            Set-DsaDefaultCredential -Key $key -Label $label
            Write-Result @{ ok = $true; kind = 'ok'; message = $r.Message; default = @{ label = $label; fingerprint = (Get-DsaFingerprint $key) } }
        }
        'remove' {
            $removed = Remove-DsaDefaultCredential
            Write-Result @{ ok = $true; removed = $removed }
        }
        'settings-get' {
            $s = Get-DsaSettings
            $modes = Get-DsaPermissionModes
            $modeList = @($modes.modes.PSObject.Properties | ForEach-Object { @{ id = $_.Name; title = $_.Value.title; description = $_.Value.description } })
            Write-Result @{ ok = $true; settings = $s; models = (Get-DsaModelCatalog).models; permissionModes = $modeList }
        }
        'settings-set' {
            $s = Get-DsaSettings
            $model = Get-Field $req 'model'
            if ($model) {
                $bare = ([string]$model) -replace '^deepseek/', ''
                if (@((Get-DsaModelCatalog).models | ForEach-Object { $_.id }) -notcontains $bare) { throw "Unknown model '$model'." }
                $s.model = "deepseek/$bare"
            }
            $mode = Get-Field $req 'permissionMode'
            if ($mode) {
                if (-not (Get-DsaPermissionModes).modes.PSObject.Properties[[string]$mode]) { throw "Unknown permission mode '$mode'." }
                $s.permissionMode = [string]$mode
            }
            $trust = Get-Field $req 'trustProjectConfig'
            if ($null -ne $trust) { $s.trustProjectConfig = [bool]$trust }
            $ws = Get-Field $req 'defaultWorkspace'
            if ($null -ne $ws) { $s.defaultWorkspace = [string]$ws }
            Save-DsaSettings $s
            Write-DsaEngineConfig | Out-Null
            Write-Result @{ ok = $true; settings = $s }
        }
        'doctor' {
            $text = & (Join-Path (Get-DsaInstallRoot) 'scripts\doctor.ps1') -NoColor *>&1 | Out-String
            Write-Result @{ ok = $true; text = (Protect-DsaText $text) }
        }
        default { throw "Unknown operation '$Operation'." }
    }
} catch {
    Write-Result @{ ok = $false; kind = 'error'; message = (Protect-DsaText $_.Exception.Message) }
    exit 1
}
