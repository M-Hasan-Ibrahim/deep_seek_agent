#Requires -Version 5.1
<#
.SYNOPSIS
  Repairs a DeepSeek Agent installation: reinstalls the pinned engine if missing or wrong,
  rebuilds the command shim and engine config, re-registers the command, recreates shortcuts
  and rebuilds the desktop app if it is missing. Credentials, settings and history are kept.
.PARAMETER RebuildDesktop  Also rebuild the desktop app even if it exists.
.PARAMETER Force           Register the command even if another `deepseek` command exists.
#>
param([switch]$RebuildDesktop, [switch]$Force)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'install.ps1') -Repair -RebuildDesktop:$RebuildDesktop -Force:$Force
exit $LASTEXITCODE
