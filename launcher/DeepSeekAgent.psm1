#Requires -Version 5.1
# DeepSeek Agent - shared PowerShell module.
# Used by the `deepseek` command (deepseek.ps1), the desktop credential helper
# (credential-helper.ps1) and the install/repair/doctor scripts.
#
# Security rules implemented here:
#  * The default API key lives only in Windows Credential Manager (generic credential,
#    per-user, protected by DPAPI). It is never written to files, logs, arguments or
#    persistent environment variables.
#  * A key is handed to an engine process only through that child's own environment block
#    (ProcessStartInfo.EnvironmentVariables). The launcher never sets it in its own
#    environment, and the engine plugin removes it from the engine's process.env.

Set-StrictMode -Version 2.0

$script:InstallRoot = Split-Path -Parent $PSScriptRoot
$script:ProductionBaseUrl = 'https://api.deepseek.com'
$script:PlaceholderKey = 'dsa-placeholder-key-managed-by-deepseek-agent-plugin'

function Get-DsaInstallRoot { $script:InstallRoot }

function Get-DsaVersion {
    $f = Join-Path $script:InstallRoot 'VERSION'
    if (Test-Path -LiteralPath $f) { return (Get-Content -LiteralPath $f -Raw).Trim() }
    return '0.0.0'
}

function Get-DsaHome {
    if ($env:DEEPSEEK_AGENT_HOME) { return $env:DEEPSEEK_AGENT_HOME }
    return (Join-Path $env:APPDATA 'DeepSeekAgent')
}

function Get-DsaDataHome {
    if ($env:XDG_DATA_HOME) { return $env:XDG_DATA_HOME }
    return (Join-Path $env:LOCALAPPDATA 'DeepSeekAgent\data')
}

function Get-DsaCredentialTarget {
    if ($env:DEEPSEEK_AGENT_CRED_TARGET) { return $env:DEEPSEEK_AGENT_CRED_TARGET }
    return 'DeepSeekAgent:default'
}

function Get-DsaEnginePath {
    Join-Path $script:InstallRoot 'agent\node_modules\opencode-ai\bin\opencode.exe'
}

function Get-DsaPluginPath {
    Join-Path $script:InstallRoot 'agent\plugin\deepseek-agent.js'
}

function Get-DsaDesktopExe {
    Join-Path $script:InstallRoot 'desktop\app\DeepSeek Agent.exe'
}

function Get-DsaBaseUrl {
    # Tests may point the agent at a local mock. This is only honoured for loopback URLs
    # and only when the explicit test switch is present in the environment.
    if ($env:DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL -eq '1' -and $env:DEEPSEEK_AGENT_BASE_URL) {
        $u = [Uri]$env:DEEPSEEK_AGENT_BASE_URL
        if ($u.Scheme -eq 'http' -and ($u.Host -eq '127.0.0.1' -or $u.Host -eq 'localhost')) {
            return $env:DEEPSEEK_AGENT_BASE_URL.TrimEnd('/')
        }
        throw 'DEEPSEEK_AGENT_BASE_URL must be a loopback http URL.'
    }
    return $script:ProductionBaseUrl
}

# ---------------------------------------------------------------------------
# Windows Credential Manager (advapi32 Cred* API)
# ---------------------------------------------------------------------------

$script:CredSource = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

namespace DeepSeekAgent {
  public static class CredMan {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDENTIAL {
      public int Flags;
      public int Type;
      public string TargetName;
      public string Comment;
      public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
      public int CredentialBlobSize;
      public IntPtr CredentialBlob;
      public int Persist;
      public int AttributeCount;
      public IntPtr Attributes;
      public string TargetAlias;
      public string UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, int type, int flags, out IntPtr credential);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite(ref CREDENTIAL credential, int flags);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDelete(string target, int type, int flags);

    [DllImport("advapi32.dll", SetLastError = false)]
    private static extern void CredFree(IntPtr buffer);

    private const int CRED_TYPE_GENERIC = 1;
    private const int CRED_PERSIST_LOCAL_MACHINE = 2;
    private const int ERROR_NOT_FOUND = 1168;

    // Returns null when not found, otherwise { userName, secret }.
    public static string[] Read(string target) {
      IntPtr ptr;
      if (!CredRead(target, CRED_TYPE_GENERIC, 0, out ptr)) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_NOT_FOUND) return null;
        throw new System.ComponentModel.Win32Exception(err);
      }
      try {
        CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
        string secret = "";
        if (c.CredentialBlobSize > 0 && c.CredentialBlob != IntPtr.Zero) {
          byte[] bytes = new byte[c.CredentialBlobSize];
          Marshal.Copy(c.CredentialBlob, bytes, 0, c.CredentialBlobSize);
          secret = Encoding.UTF8.GetString(bytes);
          Array.Clear(bytes, 0, bytes.Length);
        }
        return new string[] { c.UserName ?? "", secret };
      } finally {
        CredFree(ptr);
      }
    }

    public static void Write(string target, string userName, string secret, string comment) {
      byte[] bytes = Encoding.UTF8.GetBytes(secret);
      IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
      try {
        Marshal.Copy(bytes, 0, blob, bytes.Length);
        CREDENTIAL c = new CREDENTIAL();
        c.Type = CRED_TYPE_GENERIC;
        c.TargetName = target;
        c.Comment = comment;
        c.CredentialBlobSize = bytes.Length;
        c.CredentialBlob = blob;
        c.Persist = CRED_PERSIST_LOCAL_MACHINE;
        c.UserName = userName;
        if (!CredWrite(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      } finally {
        for (int i = 0; i < bytes.Length; i++) Marshal.WriteByte(blob, i, 0);
        Marshal.FreeHGlobal(blob);
        Array.Clear(bytes, 0, bytes.Length);
      }
    }

    public static bool Delete(string target) {
      if (CredDelete(target, CRED_TYPE_GENERIC, 0)) return true;
      int err = Marshal.GetLastWin32Error();
      if (err == ERROR_NOT_FOUND) return false;
      throw new System.ComponentModel.Win32Exception(err);
    }
  }
}
'@

function Initialize-DsaCredMan {
    if ('DeepSeekAgent.CredMan' -as [type]) { return }
    # Cache the compiled helper per source hash so later launches skip compilation.
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $hash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($script:CredSource))) -replace '-', '').Substring(0, 16)
    $cacheDir = Join-Path $env:LOCALAPPDATA 'DeepSeekAgent\cache'
    $dll = Join-Path $cacheDir "DsaCredMan-$hash.dll"
    if (Test-Path -LiteralPath $dll) {
        try { Add-Type -LiteralPath $dll; return } catch { }
    }
    try {
        if (-not (Test-Path -LiteralPath $cacheDir)) { New-Item -ItemType Directory -Path $cacheDir -Force | Out-Null }
        Add-Type -TypeDefinition $script:CredSource -OutputAssembly $dll -OutputType Library
        Add-Type -LiteralPath $dll
    } catch {
        Add-Type -TypeDefinition $script:CredSource
    }
}

function Get-DsaDefaultCredential {
    <# Returns $null or [pscustomobject]@{ Label; Key }. Handle the Key with care. #>
    Initialize-DsaCredMan
    $r = [DeepSeekAgent.CredMan]::Read((Get-DsaCredentialTarget))
    if ($null -eq $r) { return $null }
    $label = $r[0]
    if (-not $label) { $label = 'Default API' }
    return [pscustomobject]@{ Label = $label; Key = $r[1] }
}

function Write-DsaCredentialMarker {
    <# Non-secret change marker watched by the desktop app (it then reloads the default key). #>
    $dir = Get-DsaHome
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $json = [ordered]@{ changedAt = (Get-Date).ToUniversalTime().ToString('o'); target = (Get-DsaCredentialTarget) } | ConvertTo-Json
    [IO.File]::WriteAllText((Join-Path $dir 'credential-changed.json'), $json, (New-Object Text.UTF8Encoding($false)))
}

function Set-DsaDefaultCredential {
    param([Parameter(Mandatory)][string]$Key, [Parameter(Mandatory)][string]$Label)
    Initialize-DsaCredMan
    [DeepSeekAgent.CredMan]::Write((Get-DsaCredentialTarget), $Label, $Key, 'DeepSeek Agent default API key (managed by DeepSeek Agent)')
    Write-DsaCredentialMarker
}

function Remove-DsaDefaultCredential {
    Initialize-DsaCredMan
    $removed = [DeepSeekAgent.CredMan]::Delete((Get-DsaCredentialTarget))
    if ($removed) { Write-DsaCredentialMarker }
    return $removed
}

function Get-DsaFingerprint {
    param([string]$Key)
    if (-not $Key -or $Key.Length -lt 8) { return 'sk-********' }
    return ('{0}********{1}' -f $Key.Substring(0, 3), $Key.Substring($Key.Length - 4))
}

function Test-DsaKeyFormat {
    param([string]$Key)
    if (-not $Key) { return 'The API key is empty.' }
    if ($Key -match '\s') { return 'The API key must not contain spaces or line breaks.' }
    if (-not $Key.StartsWith('sk-')) { return "DeepSeek API keys start with 'sk-'." }
    if ($Key.Length -lt 20 -or $Key.Length -gt 200) { return 'The API key length looks wrong.' }
    return $null
}

function Protect-DsaText {
    <# Removes anything that looks like an API key from text before it is displayed or logged. #>
    param([string]$Text)
    if (-not $Text) { return $Text }
    return ($Text -replace 'sk-[A-Za-z0-9_\-]{8,}', 'sk-[REDACTED]')
}

function Test-DsaInputRedirected {
    try { return [Console]::IsInputRedirected } catch { return $false }
}

function Read-DsaLine {
    <# Interactive: Read-Host. Redirected stdin (automation/tests): read one line without echo. #>
    param([string]$Prompt)
    if (Test-DsaInputRedirected) {
        Write-Host "${Prompt}: " -NoNewline
        $l = [Console]::In.ReadLine()
        Write-Host ''
        if ($null -eq $l) { return '' }
        return $l
    }
    return (Read-Host -Prompt $Prompt)
}

function Read-DsaSecret {
    param([string]$Prompt = 'DeepSeek API key')
    if (Test-DsaInputRedirected) {
        Write-Host "${Prompt}: " -NoNewline
        $l = [Console]::In.ReadLine()
        Write-Host ''
        if ($null -eq $l) { return '' }
        return $l.Trim()
    }
    $secure = Read-Host -Prompt $Prompt -AsSecureString
    if ($null -eq $secure -or $secure.Length -eq 0) { return '' }
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { return ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)).Trim() }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr); $secure.Dispose() }
}

# ---------------------------------------------------------------------------
# DeepSeek API validation (free endpoints only: GET /user/balance, GET /models)
# ---------------------------------------------------------------------------

function Invoke-DsaApiGet {
    param([string]$Key, [string]$Path, [int]$TimeoutSec = 20)
    Add-Type -AssemblyName System.Net.Http
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $handler = New-Object System.Net.Http.HttpClientHandler
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromSeconds($TimeoutSec)
    try {
        $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, ((Get-DsaBaseUrl) + $Path))
        $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $Key)
        $req.Headers.Accept.ParseAdd('application/json')
        $resp = $client.SendAsync($req).GetAwaiter().GetResult()
        $body = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        return [pscustomobject]@{ Status = [int]$resp.StatusCode; Body = $body; Error = $null }
    } catch {
        $msg = $_.Exception.Message
        $inner = $_.Exception.InnerException
        while ($inner) { $msg = $inner.Message; $inner = $inner.InnerException }
        return [pscustomobject]@{ Status = 0; Body = $null; Error = (Protect-DsaText $msg) }
    } finally {
        $client.Dispose()
    }
}

function Get-DsaErrorKind {
    param([int]$Status)
    switch ($Status) {
        0 { 'network' }
        401 { 'invalid_key' }
        402 { 'insufficient_balance' }
        429 { 'rate_limited' }
        400 { 'bad_request' }
        422 { 'bad_request' }
        { $_ -ge 500 } { 'server_error' }
        default { 'unknown' }
    }
}

function Test-DsaApiKey {
    <#
      Validates a key with the cheapest official operations (both free of charge):
        GET /user/balance  -> authentication + balance
        GET /models        -> configured model availability
      Bounded retries with exponential backoff for network errors, 429 and 5xx only.
    #>
    param([Parameter(Mandatory)][string]$Key, [string]$Model = 'deepseek-flash', [int]$MaxAttempts = 3)
    $formatError = Test-DsaKeyFormat $Key
    if ($formatError -and -not ($env:DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL -eq '1')) {
        return [pscustomobject]@{ Ok = $false; Kind = 'invalid_format'; Message = $formatError; Balance = $null }
    }
    $res = $null
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        $res = Invoke-DsaApiGet -Key $Key -Path '/user/balance'
        $kind = Get-DsaErrorKind $res.Status
        if ($res.Status -eq 200 -or $kind -in @('invalid_key', 'insufficient_balance', 'bad_request', 'unknown')) { break }
        if ($attempt -lt $MaxAttempts) { Start-Sleep -Milliseconds ([int](500 * [Math]::Pow(2, $attempt))) }
    }
    if ($res.Status -ne 200) {
        $kind = Get-DsaErrorKind $res.Status
        $message = switch ($kind) {
            'network' { "Network error: could not reach $(Get-DsaBaseUrl) ($($res.Error))." }
            'invalid_key' { 'Authentication failed: the API key is invalid or was revoked (HTTP 401).' }
            'insufficient_balance' { 'The DeepSeek account has insufficient balance (HTTP 402). Top up at platform.deepseek.com.' }
            'rate_limited' { 'Rate limit reached (HTTP 429). Wait a moment and try again.' }
            'server_error' { "DeepSeek server error (HTTP $($res.Status)). The service may be overloaded; try again later." }
            default { "Unexpected response from DeepSeek (HTTP $($res.Status))." }
        }
        return [pscustomobject]@{ Ok = $false; Kind = $kind; Message = $message; Balance = $null }
    }
    $balance = $null
    try { $balance = $res.Body | ConvertFrom-Json } catch { }
    $balanceText = $null
    if ($balance -and $balance.balance_infos) {
        $balanceText = ($balance.balance_infos | ForEach-Object { "$($_.total_balance) $($_.currency)" }) -join ', '
    }
    if ($balance -and $balance.PSObject.Properties['is_available'] -and -not $balance.is_available) {
        return [pscustomobject]@{ Ok = $false; Kind = 'insufficient_balance'; Message = "The key is valid but the account balance is not sufficient for API calls (balance: $balanceText)."; Balance = $balanceText }
    }
    $models = Invoke-DsaApiGet -Key $Key -Path '/models'
    if ($models.Status -eq 200) {
        $ids = @()
        try { $ids = @(($models.Body | ConvertFrom-Json).data | ForEach-Object { $_.id }) } catch { }
        $bare = $Model -replace '^deepseek/', ''
        if ($ids.Count -gt 0 -and -not ($ids -contains $bare)) {
            return [pscustomobject]@{ Ok = $false; Kind = 'invalid_model'; Message = "The key is valid, but the configured model '$bare' is not offered by the API (available: $($ids -join ', '))."; Balance = $balanceText }
        }
    }
    return [pscustomobject]@{ Ok = $true; Kind = 'ok'; Message = "Connection OK. Balance: $balanceText"; Balance = $balanceText }
}

# ---------------------------------------------------------------------------
# Settings and engine configuration (non-sensitive, %APPDATA%\DeepSeekAgent)
# ---------------------------------------------------------------------------

function Get-DsaModelCatalog {
    Get-Content -LiteralPath (Join-Path $script:InstallRoot 'agent\config\models.json') -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Get-DsaPermissionModes {
    Get-Content -LiteralPath (Join-Path $script:InstallRoot 'agent\config\permission-modes.json') -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Get-DsaSettings {
    $defaults = [ordered]@{
        schemaVersion      = 1
        model              = 'deepseek/deepseek-flash'
        permissionMode     = 'approval'
        trustProjectConfig = $false
        trustedProjects    = @()
        defaultWorkspace   = ''
    }
    $file = Join-Path (Get-DsaHome) 'settings.json'
    if (Test-Path -LiteralPath $file) {
        try {
            $data = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($p in $data.PSObject.Properties) { $defaults[$p.Name] = $p.Value }
        } catch {
            Write-Warning "settings.json is not valid JSON; using defaults. Run 'deepseek --doctor'."
        }
    }
    if (-not $defaults.model.Contains('/')) { $defaults.model = "deepseek/$($defaults.model)" }
    return [pscustomobject]$defaults
}

function Save-DsaSettings {
    param([Parameter(Mandatory)]$Settings)
    $dir = Get-DsaHome
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $file = Join-Path $dir 'settings.json'
    $tmp = "$file.tmp"
    $json = $Settings | ConvertTo-Json -Depth 6
    [IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $file -Force
}

function Get-DsaEngineConfigPath { Join-Path (Get-DsaHome) 'opencode.json' }

function Write-DsaEngineConfig {
    <# Generates the OpenCode config used by both the terminal and desktop. Contains no secrets. #>
    $settings = Get-DsaSettings
    $modes = Get-DsaPermissionModes
    $pluginUrl = ([Uri](Get-DsaPluginPath)).AbsoluteUri
    $config = [ordered]@{
        '$schema'          = 'https://opencode.ai/config.json'
        model              = $settings.model
        small_model        = 'deepseek/deepseek-flash'
        enabled_providers  = @('deepseek')
        share              = 'disabled'
        autoupdate         = $false
        shell              = 'powershell'
        plugin             = @($pluginUrl)
        provider           = [ordered]@{
            deepseek = [ordered]@{
                options = [ordered]@{
                    # Not a key: the deepseek-agent plugin attaches the real key per request.
                    apiKey  = $script:PlaceholderKey
                    baseURL = (Get-DsaBaseUrl)
                }
            }
        }
        permission         = $modes.modes.($modes.default).permission
    }
    $dir = Get-DsaHome
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $file = Get-DsaEngineConfigPath
    $json = $config | ConvertTo-Json -Depth 10
    [IO.File]::WriteAllText("$file.tmp", $json, (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath "$file.tmp" -Destination $file -Force
    # Marker read by the desktop app to locate this installation.
    $marker = [ordered]@{ installRoot = $script:InstallRoot; version = (Get-DsaVersion) } | ConvertTo-Json
    [IO.File]::WriteAllText((Join-Path $dir 'install.json'), $marker, (New-Object Text.UTF8Encoding($false)))
    return $file
}

function Get-DsaProjectConfigMarkers {
    <# Returns project-level OpenCode configuration that would run/alter the agent, if any. #>
    param([string]$Directory)
    $found = @()
    $dir = (Resolve-Path -LiteralPath $Directory).ProviderPath
    while ($dir) {
        foreach ($name in @('opencode.json', 'opencode.jsonc', '.opencode')) {
            $p = Join-Path $dir $name
            if (Test-Path -LiteralPath $p) { $found += $p }
        }
        if (Test-Path -LiteralPath (Join-Path $dir '.git')) { break }
        $parent = Split-Path -Parent $dir
        if (-not $parent -or $parent -eq $dir) { break }
        $dir = $parent
    }
    # The user's own global OpenCode directory is not a project.
    $globalDir = Join-Path $env:USERPROFILE '.config\opencode'
    return @($found | Where-Object { -not $_.StartsWith($globalDir, [StringComparison]::OrdinalIgnoreCase) })
}

# ---------------------------------------------------------------------------
# Launching the engine
# ---------------------------------------------------------------------------

function ConvertTo-DsaCommandLineArg {
    <# Quotes one argument following the MSVCRT/CommandLineToArgvW rules. #>
    param([string]$Arg)
    if ($Arg -eq '') { return '""' }
    if ($Arg -notmatch '[\s"]') { return $Arg }
    $sb = New-Object Text.StringBuilder
    [void]$sb.Append('"')
    $backslashes = 0
    foreach ($ch in $Arg.ToCharArray()) {
        if ($ch -eq '\') { $backslashes++; continue }
        if ($ch -eq '"') {
            [void]$sb.Append('\', $backslashes * 2 + 1)
            [void]$sb.Append('"')
        } else {
            if ($backslashes -gt 0) { [void]$sb.Append('\', $backslashes) }
            [void]$sb.Append($ch)
        }
        $backslashes = 0
    }
    if ($backslashes -gt 0) { [void]$sb.Append('\', $backslashes * 2) }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function Get-DsaEngineEnvironment {
    <# Non-secret environment for an engine process. #>
    param([string]$PermissionMode = 'approval', [switch]$DisableProjectConfig)
    $modes = Get-DsaPermissionModes
    if (-not $modes.modes.PSObject.Properties[$PermissionMode]) { throw "Unknown permission mode '$PermissionMode'." }
    $vars = [ordered]@{
        OPENCODE_CONFIG                    = (Get-DsaEngineConfigPath)
        OPENCODE_PERMISSION                = ($modes.modes.$PermissionMode.permission | ConvertTo-Json -Depth 6 -Compress)
        OPENCODE_DISABLE_AUTOUPDATE        = '1'
        OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = '1'
        OPENCODE_ENABLE_EXA                = '1'
        DEEPSEEK_AGENT_PERMISSION_MODE     = $PermissionMode
    }
    if ($DisableProjectConfig) { $vars['OPENCODE_DISABLE_PROJECT_CONFIG'] = '1' }
    # Conversation history shared by the terminal and desktop app, separate from any other
    # OpenCode installation (the desktop app applies the same rule).
    if (-not $env:XDG_DATA_HOME) { $vars['XDG_DATA_HOME'] = (Get-DsaDataHome) }
    return $vars
}

function Start-DsaEngine {
    <#
      Runs the OpenCode engine attached to the current console and waits for it.
      The API key is placed ONLY in the child's environment block.
    #>
    param(
        [Parameter(Mandatory)][string]$Key,
        [Parameter(Mandatory)][string]$Label,
        [ValidateSet('default', 'session')][string]$CredentialMode = 'default',
        [Parameter(Mandatory)][string]$Directory,
        [string]$Model,
        [string]$PermissionMode = 'approval',
        [switch]$DisableProjectConfig,
        [string[]]$EngineArgs = @(),
        # Non-interactive single task (`opencode run`); permission prompts are auto-rejected.
        [string]$RunMessage
    )
    $exe = Get-DsaEnginePath
    if (-not (Test-Path -LiteralPath $exe)) { throw "Agent engine not found at '$exe'. Run scripts\repair.ps1." }
    $argList = New-Object System.Collections.Generic.List[string]
    if ($RunMessage) { $argList.Add('run') } else { $argList.Add($Directory) }
    if ($Model) { $argList.Add('--model'); $argList.Add($Model) }
    foreach ($a in $EngineArgs) { $argList.Add($a) }
    if ($RunMessage) { $argList.Add($RunMessage) }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = (($argList | ForEach-Object { ConvertTo-DsaCommandLineArg $_ }) -join ' ')
    $psi.WorkingDirectory = $Directory
    $psi.UseShellExecute = $false
    foreach ($kv in (Get-DsaEngineEnvironment -PermissionMode $PermissionMode -DisableProjectConfig:$DisableProjectConfig).GetEnumerator()) {
        $psi.EnvironmentVariables[$kv.Key] = $kv.Value
    }
    # OpenCode resolves its project directory from PWD before the real cwd. A stale PWD
    # inherited from e.g. Git Bash would otherwise point the agent at the wrong folder.
    $psi.EnvironmentVariables['PWD'] = $Directory
    # Never let an inherited DEEPSEEK_API_KEY reach the engine; the plugin supplies the key.
    if ($psi.EnvironmentVariables.ContainsKey('DEEPSEEK_API_KEY')) { $psi.EnvironmentVariables.Remove('DEEPSEEK_API_KEY') }
    $psi.EnvironmentVariables['DEEPSEEK_AGENT_KEY_HANDOFF'] = $Key
    $psi.EnvironmentVariables['DEEPSEEK_AGENT_KEY_LABEL'] = $Label
    $psi.EnvironmentVariables['DEEPSEEK_AGENT_KEY_MODE'] = $CredentialMode

    $proc = [System.Diagnostics.Process]::Start($psi)
    # Drop our references to the secret as early as possible.
    $psi.EnvironmentVariables.Remove('DEEPSEEK_AGENT_KEY_HANDOFF')
    $psi = $null
    try {
        $proc.WaitForExit()
    } finally {
        # If PowerShell was interrupted (Ctrl+C), keep waiting so the console is not shared
        # between two interactive programs.
        if (-not $proc.HasExited) { $proc.WaitForExit() }
    }
    return $proc.ExitCode
}

Export-ModuleMember -Function *-Dsa*
