#Requires -Version 5.1
# DeepSeek Agent - `deepseek` command (invoked through bin\deepseek.exe).
# Arguments are parsed manually so that GNU-style flags (--default) work unchanged.

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
Import-Module (Join-Path $PSScriptRoot 'DeepSeekAgent.psm1') -Force -DisableNameChecking

$Root = Get-DsaInstallRoot

function Show-Help {
    @"
DeepSeek Agent $(Get-DsaVersion) - AI coding agent powered by the DeepSeek API (engine: OpenCode)

USAGE
  deepseek [options] [directory]

Without options an API-key menu is shown, then the interactive agent starts in the
current directory (or in [directory]).

OPTIONS
  --default            Start immediately with the default API key (no menu)
  --temporary          Ask for a session-only API key, then start
  --set-default        Securely replace the default API key, then start
  --desktop            Open the DeepSeek Agent desktop application
  --doctor             Run diagnostics (never prints secrets)
  --version, -v        Show application and engine versions
  --help, -h           Show this help

  --model, -m <id>     Model for this session: deepseek-flash | deepseek-v4-pro
  --mode <mode>        Permissions: readonly | approval (default) | trusted
  --plan               Same as --mode readonly
  --trusted            Same as --mode trusted (autonomous; risky operations still ask)
  --continue, -c       Continue the most recent conversation in this directory
  --session, -s <id>   Resume a specific conversation (also ones started in the desktop app)
  --label <name>       Label for a --temporary key
  --run "<task>"       Run one task non-interactively and print the result
                       (approval prompts are automatically declined in this mode)
  --list-models        List the available models
  --no-color           Plain output

NOTES
  * Inference runs remotely on the DeepSeek API: your prompts and the code context the
    agent reads are sent to DeepSeek. Tools run locally as your Windows user.
  * The default key is stored in Windows Credential Manager ("$(Get-DsaCredentialTarget)").
  * Session-only keys are kept in memory and never written to disk.
"@
}

function Write-Title {
    $line = '-' * 44
    Write-Host $line -ForegroundColor DarkCyan
    Write-Host '              DEEPSEEK AGENT' -ForegroundColor Cyan
    Write-Host $line -ForegroundColor DarkCyan
}

function Get-DefaultDisplay {
    try {
        $c = Get-DsaDefaultCredential
    } catch {
        return 'Unavailable (Credential Manager error)'
    }
    if ($null -eq $c) { return $null }
    $fp = Get-DsaFingerprint $c.Key
    $c = $null
    return $fp
}

function Read-Label {
    param([string]$Prompt, [string]$Default)
    $l = Read-DsaLine -Prompt "$Prompt [$Default]"
    if (-not $l) { $l = $Default }
    $l = ($l -replace '[\r\n\t]', ' ').Trim()
    if ($l.Length -gt 60) { $l = $l.Substring(0, 60) }
    return $l
}

function Read-YesNo {
    param([string]$Prompt, [bool]$Default = $false)
    $suffix = if ($Default) { '[Y/n]' } else { '[y/N]' }
    $a = Read-DsaLine -Prompt "$Prompt $suffix"
    if (-not $a) { return $Default }
    return $a.Trim().ToLowerInvariant().StartsWith('y')
}

function Invoke-Validation {
    param([string]$Key, [string]$Model)
    Write-Host 'Validating key with the official DeepSeek API (free balance/models check)...' -ForegroundColor DarkGray
    $r = Test-DsaApiKey -Key $Key -Model $Model
    if ($r.Ok) { Write-Host "  OK - $($r.Message)" -ForegroundColor Green }
    else { Write-Host "  FAILED - $($r.Message)" -ForegroundColor Red }
    return $r
}

function Set-NewDefault {
    <# Returns a credential object on success, $null otherwise. #>
    param([string]$Model)
    $key = Read-DsaSecret -Prompt 'New default DeepSeek API key (input hidden)'
    $fmt = Test-DsaKeyFormat $key
    if ($fmt) { Write-Host $fmt -ForegroundColor Red; return $null }
    $label = Read-Label -Prompt 'Name for this key' -Default 'Personal API'
    $r = Invoke-Validation -Key $key -Model $Model
    if (-not $r.Ok) {
        Write-Host 'The default key was NOT changed.' -ForegroundColor Yellow
        return $null
    }
    $old = Get-DefaultDisplay
    $msg = if ($old) { "Replace the current default ($old) with '$label' ($(Get-DsaFingerprint $key))?" } else { "Save '$label' ($(Get-DsaFingerprint $key)) as the default key?" }
    if (-not (Read-YesNo $msg $true)) { Write-Host 'Cancelled. The default key was NOT changed.' -ForegroundColor Yellow; return $null }
    Set-DsaDefaultCredential -Key $key -Label $label
    Write-Host "Default key saved to Windows Credential Manager as '$label' ($(Get-DsaFingerprint $key))." -ForegroundColor Green
    Write-Host 'New terminal and desktop sessions will use it. Already-running terminal sessions keep their key.' -ForegroundColor DarkGray
    return [pscustomobject]@{ Key = $key; Label = $label; Mode = 'default' }
}

function Get-TemporaryCredential {
    param([string]$Model, [string]$Label)
    $key = Read-DsaSecret -Prompt 'Session-only DeepSeek API key (input hidden, not saved)'
    $fmt = Test-DsaKeyFormat $key
    if ($fmt) { Write-Host $fmt -ForegroundColor Red; return $null }
    if (-not $Label) { $Label = Read-Label -Prompt 'Optional label for this session' -Default 'Session key' }
    $r = Invoke-Validation -Key $key -Model $Model
    if (-not $r.Ok -and -not (Read-YesNo 'Use this key anyway?' $false)) { return $null }
    return [pscustomobject]@{ Key = $key; Label = $Label; Mode = 'session' }
}

function Get-DefaultCredentialOrNull {
    $c = Get-DsaDefaultCredential
    if ($null -eq $c) { return $null }
    return [pscustomobject]@{ Key = $c.Key; Label = $c.Label; Mode = 'default' }
}

function Invoke-FirstRun {
    param([string]$Model)
    Write-Host ''
    Write-Host 'No default DeepSeek API key is configured yet.' -ForegroundColor Yellow
    Write-Host 'Create a key at https://platform.deepseek.com/api_keys . It will be stored in Windows Credential Manager.'
    Write-Host ''
    Write-Host '[1] Configure a default API key now'
    Write-Host '[2] Use a key for this session only'
    Write-Host '[3] Exit'
    switch ((Read-DsaLine 'Select an option').Trim()) {
        '1' { return Set-NewDefault -Model $Model }
        '2' { return Get-TemporaryCredential -Model $Model }
        default { return $null }
    }
}

function Show-Menu {
    param([string]$Directory, [string]$Model, [string]$Mode)
    while ($true) {
        Write-Title
        Write-Host ''
        Write-Host "Working directory: $Directory"
        $c = $null
        try { $c = Get-DsaDefaultCredential } catch { Write-Host "Credential Manager error: $(Protect-DsaText $_.Exception.Message)" -ForegroundColor Red }
        if ($c) { Write-Host "Default API: $($c.Label) ($(Get-DsaFingerprint $c.Key))" } else { Write-Host 'Default API: (not configured)' -ForegroundColor Yellow }
        $c = $null
        Write-Host "Model: $Model    Permissions: $Mode" -ForegroundColor DarkGray
        Write-Host ''
        Write-Host '[1] Use default API key'
        Write-Host '[2] Use another API key for this session only'
        Write-Host '[3] Change default API key'
        Write-Host '[4] Exit'
        Write-Host ''
        $choice = (Read-DsaLine 'Select an option').Trim()
        Write-Host ('-' * 44) -ForegroundColor DarkCyan
        switch ($choice) {
            '1' {
                $cred = Get-DefaultCredentialOrNull
                if ($cred) { return $cred }
                $cred = Invoke-FirstRun -Model $Model
                if ($cred) { return $cred }
                return $null
            }
            '2' { $cred = Get-TemporaryCredential -Model $Model; if ($cred) { return $cred } }
            '3' { $cred = Set-NewDefault -Model $Model; if ($cred) { return $cred } }
            '4' { return $null }
            default { Write-Host 'Please enter 1, 2, 3 or 4.' -ForegroundColor Yellow }
        }
        Write-Host ''
    }
}

function Resolve-Model {
    param([string]$Value)
    if (-not $Value) { return $null }
    $bare = $Value -replace '^deepseek/', ''
    $catalog = Get-DsaModelCatalog
    $ids = @($catalog.models | ForEach-Object { $_.id })
    if ($ids -notcontains $bare) { throw "Unknown model '$Value'. Available: $($ids -join ', ')" }
    return "deepseek/$bare"
}

function Confirm-ProjectTrust {
    <# Returns $true if project-level OpenCode config may be loaded for this directory. #>
    param([string]$Directory, $Settings)
    if ($Settings.trustProjectConfig) { return $true }
    $markers = @(Get-DsaProjectConfigMarkers -Directory $Directory)
    if ($markers.Count -eq 0) { return $true }   # nothing to load -> AGENTS.md etc. stay enabled
    $root = Split-Path -Parent $markers[0]
    if (@($Settings.trustedProjects) -contains $root) { return $true }
    Write-Host ''
    Write-Host 'This project contains its own OpenCode configuration:' -ForegroundColor Yellow
    $markers | ForEach-Object { Write-Host "  $_" }
    Write-Host 'Project configuration can add plugins, MCP servers and commands that run code on your computer.'
    if (Read-YesNo 'Trust this project and load its configuration?' $false) {
        if (Read-YesNo 'Remember this decision for this project?' $true) {
            $Settings.trustedProjects = @(@($Settings.trustedProjects) + $root | Select-Object -Unique)
            Save-DsaSettings $Settings
        }
        return $true
    }
    Write-Host 'Project configuration will be ignored for this session.' -ForegroundColor DarkGray
    return $false
}

function Open-Desktop {
    $exe = Get-DsaDesktopExe
    if (-not (Test-Path -LiteralPath $exe)) {
        Write-Host "Desktop application not found at '$exe'. Run scripts\install.ps1 (or scripts\repair.ps1)." -ForegroundColor Red
        return 1
    }
    Start-Process -FilePath $exe | Out-Null
    Write-Host 'DeepSeek Agent desktop application started.'
    return 0
}

function Show-Version {
    $engine = Get-DsaEnginePath
    $engineVersion = if (Test-Path -LiteralPath $engine) { (& $engine --version 2>$null | Select-Object -First 1) } else { 'not installed' }
    $desktop = Get-DsaDesktopExe
    $desktopVersion = if (Test-Path -LiteralPath $desktop) { (Get-Item -LiteralPath $desktop).VersionInfo.ProductVersion } else { 'not installed' }
    Write-Output "DeepSeek Agent  $(Get-DsaVersion)"
    Write-Output "OpenCode engine $engineVersion (terminal)"
    Write-Output "Desktop app     $desktopVersion (OpenCode desktop, patched)"
}

# ----------------------------------------------------------------------------------------
# Argument parsing
# ----------------------------------------------------------------------------------------
$action = 'menu'
$modelArg = $null
$modeArg = $null
$labelArg = $null
$runArg = $null
$directoryArg = $null
$engineArgs = New-Object System.Collections.Generic.List[string]

$i = 0
$argv = @($args)
function Get-NextArg { param([string]$Name)
    if ($script:i + 1 -ge $script:argv.Count) { throw "Option $Name requires a value." }
    $script:i++
    return [string]$script:argv[$script:i]
}

try {
    while ($i -lt $argv.Count) {
        $a = [string]$argv[$i]
        switch -CaseSensitive ($a) {
            { $_ -in '--help', '-h', '/?' } { $action = 'help'; break }
            { $_ -in '--version', '-v', '-V' } { $action = 'version'; break }
            '--doctor' { $action = 'doctor'; break }
            '--desktop' { $action = 'desktop'; break }
            '--default' { $action = 'default'; break }
            '--temporary' { $action = 'temporary'; break }
            '--set-default' { $action = 'set-default'; break }
            '--list-models' { $action = 'list-models'; break }
            { $_ -in '--model', '-m' } { $modelArg = Get-NextArg $a; break }
            '--mode' { $modeArg = Get-NextArg $a; break }
            '--plan' { $modeArg = 'readonly'; break }
            { $_ -in '--trusted', '--auto' } { $modeArg = 'trusted'; break }
            '--label' { $labelArg = Get-NextArg $a; break }
            '--run' { $runArg = Get-NextArg $a; break }
            { $_ -in '--continue', '-c' } { $engineArgs.Add('--continue'); break }
            { $_ -in '--session', '-s' } { $engineArgs.Add('--session'); $engineArgs.Add((Get-NextArg $a)); break }
            '--no-color' { break }
            default {
                if ($a.StartsWith('-')) { throw "Unknown option '$a'. Run 'deepseek --help'." }
                if ($directoryArg) { throw "Only one directory may be given ('$directoryArg', '$a')." }
                $directoryArg = $a
            }
        }
        $i++
    }

    switch ($action) {
        'help' { Show-Help; exit 0 }
        'version' { Show-Version; exit 0 }
        'doctor' { & (Join-Path $Root 'scripts\doctor.ps1'); exit $LASTEXITCODE }
        'desktop' { exit (Open-Desktop) }
        'list-models' {
            (Get-DsaModelCatalog).models | ForEach-Object { Write-Output ("{0,-18} {1} - {2}" -f $_.id, $_.title, $_.description) }
            exit 0
        }
    }

    $settings = Get-DsaSettings
    $model = if ($modelArg) { Resolve-Model $modelArg } else { $settings.model }
    $mode = if ($modeArg) { $modeArg } else { $settings.permissionMode }
    $modes = Get-DsaPermissionModes
    if (-not $modes.modes.PSObject.Properties[$mode]) { throw "Unknown permission mode '$mode'. Use readonly, approval or trusted." }

    $directory = if ($directoryArg) { $directoryArg } else { (Get-Location).ProviderPath }
    if (-not (Test-Path -LiteralPath $directory -PathType Container)) { throw "Directory not found: $directory" }
    $directory = (Resolve-Path -LiteralPath $directory).ProviderPath

    if (-not (Test-Path -LiteralPath (Get-DsaEngineConfigPath))) { Write-DsaEngineConfig | Out-Null }

    $cred = $null
    switch ($action) {
        'default' {
            $cred = Get-DefaultCredentialOrNull
            if (-not $cred) { Write-Host 'No default API key is configured.' -ForegroundColor Yellow; $cred = Invoke-FirstRun -Model $model }
        }
        'temporary' { $cred = Get-TemporaryCredential -Model $model -Label $labelArg }
        'set-default' { $cred = Set-NewDefault -Model $model }
        default { $cred = Show-Menu -Directory $directory -Model $model -Mode $mode }
    }
    if (-not $cred) { Write-Host 'Exiting.'; exit 0 }

    $trustProject = Confirm-ProjectTrust -Directory $directory -Settings $settings
    $scopeText = if ($cred.Mode -eq 'session') { 'session-only key (not saved)' } else { 'default key' }
    Write-Host ''
    Write-Host "Starting DeepSeek Agent in $directory" -ForegroundColor Cyan
    Write-Host "  API: $($cred.Label) ($(Get-DsaFingerprint $cred.Key)) - $scopeText" -ForegroundColor DarkGray
    Write-Host "  Model: $model   Permissions: $($modes.modes.$mode.title)" -ForegroundColor DarkGray
    Write-Host '  Prompts and code context are sent to the DeepSeek API; tools run locally.' -ForegroundColor DarkGray
    Write-Host ''

    $code = Start-DsaEngine -Key $cred.Key -Label $cred.Label -CredentialMode $cred.Mode -Directory $directory `
        -Model $model -PermissionMode $mode -DisableProjectConfig:(-not $trustProject) -EngineArgs $engineArgs.ToArray() `
        -RunMessage $runArg
    $cred = $null
    [GC]::Collect()
    exit $code
} catch {
    Write-Host "deepseek: $(Protect-DsaText $_.Exception.Message)" -ForegroundColor Red
    exit 1
}
