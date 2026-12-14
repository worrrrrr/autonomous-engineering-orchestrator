#Requires -Version 5.1
<#
.SYNOPSIS
  Install AEO (Autonomous Engineering Orchestrator) for the current user on Windows.

.DESCRIPTION
  Downloads a release zip from GitHub, extracts it to $HOME\.aeo\app, creates an
  aeo.cmd shim in $HOME\.aeo\bin and adds that directory to the user PATH.
  Requires Node.js >= 26 on PATH. No npm install is needed.

.EXAMPLE
  irm https://raw.githubusercontent.com/worrrrrr/autonomous-engineering-orchestrator/main/scripts/install.ps1 | iex

.EXAMPLE
  .\scripts\install.ps1 -Version v0.1.0

.EXAMPLE
  .\scripts\install.ps1 -Version latest -NoPath
#>
[CmdletBinding()]
param(
  [string]$Version = 'latest',
  [string]$InstallDir = (Join-Path $HOME '.aeo'),
  [switch]$NoPath
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = 'worrrrrr/autonomous-engineering-orchestrator'

function Write-Step {
  param([string]$Message)
  Write-Host "[aeo-install] $Message"
}

function Resolve-ReleaseVersion {
  param([string]$Requested)

  if ($Requested -and $Requested -ne 'latest') {
    if ($Requested -notmatch '^v') { return "v$Requested" }
    return $Requested
  }

  Write-Step 'resolving latest release from GitHub...'
  $headers = @{
    'User-Agent' = 'aeo-installer'
    'Accept'     = 'application/vnd.github+json'
  }
  $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers
  if (-not $release -or -not $release.tag_name) {
    throw "Could not determine the latest release for $Repo. Pass -Version vX.Y.Z explicitly."
  }
  return [string]$release.tag_name
}

# 1. Verify Node.js >= 26 (AEO runs TypeScript natively and uses node:sqlite).
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  throw 'Node.js >= 26 is required, but "node" was not found on PATH. Install Node.js 26+ from https://nodejs.org and re-run.'
}
$nodeVersionRaw = (& node --version 2>$null | Out-String).Trim()
if ($nodeVersionRaw -notmatch '^v(?<major>\d+)\.') {
  throw "Could not parse Node.js version '$nodeVersionRaw'. Node.js >= 26 is required."
}
$nodeMajor = [int]$Matches['major']
if ($nodeMajor -lt 26) {
  throw "Node.js >= 26 is required (found $nodeVersionRaw). Install Node.js 26+ from https://nodejs.org and re-run."
}
Write-Step "found Node.js $nodeVersionRaw"

# 2. Resolve version and build download URL.
$resolvedVersion = Resolve-ReleaseVersion -Requested $Version
$url = "https://github.com/$Repo/releases/download/$resolvedVersion/aeo-orchestrator-$resolvedVersion.zip"
Write-Step "downloading $url"

$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("aeo-install-" + [Guid]::NewGuid().ToString('N'))
$zipPath = Join-Path $tempRoot "aeo-orchestrator-$resolvedVersion.zip"
$appDir = Join-Path $InstallDir 'app'
$binDir = Join-Path $InstallDir 'bin'

try {
  New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
  Invoke-WebRequest -Uri $url -OutFile $zipPath -UseBasicParsing

  # 3. Clean old app directory and extract the release.
  if (Test-Path -LiteralPath $appDir) {
    Write-Step "removing previous install at $appDir"
    Remove-Item -LiteralPath $appDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path $appDir -Force | Out-Null
  Expand-Archive -LiteralPath $zipPath -DestinationPath $appDir -Force

  $cliPath = Join-Path $appDir 'src\cli.ts'
  if (-not (Test-Path -LiteralPath $cliPath)) {
    throw "Release archive did not contain src\cli.ts (expected at $cliPath)."
  }

  # 4. Create the aeo.cmd shim using a path relative to the shim itself. The file
  #    stays pure ASCII: %~dp0.. resolves bin\.. to the .aeo root, so non-ASCII
  #    install paths (and '%' in paths) are never baked into the batch file.
  New-Item -ItemType Directory -Path $binDir -Force | Out-Null
  $shimPath = Join-Path $binDir 'aeo.cmd'
  $shim = "@echo off`r`nnode `"%~dp0..\app\src\cli.ts`" %*`r`n"
  [System.IO.File]::WriteAllText($shimPath, $shim, [System.Text.Encoding]::ASCII)
  Write-Step "installed shim $shimPath"

  # 5. Add the shim directory to the user PATH (unless -NoPath).
  if (-not $NoPath) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @()
    if ($userPath) {
      $entries = $userPath -split ';' | Where-Object { $_ -and $_.Trim() -ne '' }
    }
    $alreadyOnPath = $false
    foreach ($entry in $entries) {
      if ($entry.Trim().TrimEnd('\') -ieq $binDir.TrimEnd('\')) {
        $alreadyOnPath = $true
        break
      }
    }
    if (-not $alreadyOnPath) {
      $newUserPath = (@($entries) + $binDir) -join ';'
      [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
      Write-Step "added $binDir to user PATH (open a new terminal to pick it up)"
    } else {
      Write-Step "$binDir is already on the user PATH"
    }
    if (($env:Path -split ';') -notcontains $binDir) {
      $env:Path = "$binDir;$env:Path"
    }
  }

  Write-Step "AEO $resolvedVersion installed to $appDir"
  Write-Host ''
  Write-Host 'Done! Try:'
  Write-Host '  aeo version'
  Write-Host '  aeo serve'
  Write-Host ''
  Write-Host "If 'aeo' is not recognized yet, open a new terminal or run:"
  Write-Host "  & `"$shimPath`" version"
}
finally {
  if (Test-Path -LiteralPath $tempRoot) {
    Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
