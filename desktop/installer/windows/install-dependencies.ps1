<#
    AI Photo Editing - Windows optional runtime installer (online edition).

    Called from:
      * the NSIS installer hook (POSTINSTALL), with -InstallDir "$INSTDIR"
      * the in-app setup wizard ("retry download"), with -InstallDir <app data dir>

    Behaviour:
      * Downloads the pinned Python runtime and Codex CLI from the manifest that
        sits next to this script (dependencies.json) and verifies sha256.
      * If WebView2 is missing, downloads the official Evergreen bootstrapper and
        runs it silently.
      * Every component is best effort: a failure is recorded and the script keeps
        going, then writes install-report.json and exits with code 2 so the caller
        can show the "manual install" hint.
#>
param(
    [Parameter(Mandatory = $true)][string]$InstallDir,
    [switch]$SkipWebView2,
    # Optional installer-only override.
    [string]$ProxyUrl
)

$ErrorActionPreference = 'Continue'
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch { }
$ProgressPreference = 'SilentlyContinue'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$manifestPath = Join-Path $scriptDir 'dependencies.json'
$runtimeDir = Join-Path $InstallDir 'runtime'
$reportPath = Join-Path $InstallDir 'install-report.json'

function Write-Log([string]$message) {
    # Write-Host (not Write-Output): log lines must not become part of a function's return value.
    Write-Host ('[aiphoto-install] ' + $message)
}

$items = New-Object System.Collections.ArrayList

function Add-Report([string]$id, [bool]$ok, [string]$detail, [string]$manualUrl) {
    [void]$items.Add(@{ id = $id; ok = $ok; detail = $detail; manualUrl = $manualUrl })
}

function Save-Report {
    try {
        $report = @{
            target    = $archKey
            updatedAt = (Get-Date).ToString('o')
            items     = $items
        }
        $json = $report | ConvertTo-Json -Depth 5
        [IO.File]::WriteAllText($reportPath, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch {
        Write-Log ('could not write report: ' + $_.Exception.Message)
    }
}

function Get-Sha256([string]$path) {
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
}

function Download-File([string]$url, [string]$dest) {
    $parent = Split-Path -Parent $dest
    if (!(Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    try {
        $request = @{
            Uri             = $url
            OutFile         = $dest
            UseBasicParsing = $true
            TimeoutSec      = 900
            Headers         = @{ 'User-Agent' = 'AIPhotoInstaller/0.1' }
        }
        if ($ProxyUrl) { $request.Proxy = $ProxyUrl }
        Invoke-WebRequest @request | Out-Null
        return $true
    } catch {
        Write-Log ('download failed: ' + $_.Exception.GetType().Name)
        return $false
    }
}

function Install-Python {
    $dst = Join-Path $runtimeDir 'python'
    $exe = Join-Path $dst 'python.exe'
    if (Test-Path -LiteralPath $exe) {
        Write-Log 'python already present'
        return $true
    }
    $entry = $target.python
    if ($null -eq $entry) { return $false }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('aiphoto-py-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $archive = Join-Path $tmp 'python.tar.gz'
    try {
        Write-Log ('downloading Python ' + $entry.version + ' ...')
        if (!(Download-File $entry.url $archive)) { return $false }
        $hash = Get-Sha256 $archive
        if ($hash -ne $entry.sha256) {
            Write-Log ('python sha256 mismatch: ' + $hash)
            return $false
        }
        & tar.exe -xzf $archive -C $tmp 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Log 'tar extraction failed for python'
            return $false
        }
        $extracted = Join-Path $tmp 'python'
        if (!(Test-Path -LiteralPath (Join-Path $extracted 'python.exe'))) {
            Write-Log 'python archive did not contain python/python.exe'
            return $false
        }
        if (Test-Path -LiteralPath $dst) { Remove-Item -Recurse -Force -LiteralPath $dst -ErrorAction SilentlyContinue }
        if (!(Test-Path -LiteralPath $runtimeDir)) { New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null }
        Move-Item -LiteralPath $extracted -Destination $dst
        return (Test-Path -LiteralPath $exe)
    } catch {
        Write-Log ('python install error: ' + $_.Exception.Message)
        return $false
    } finally {
        Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
    }
}

function Install-Codex {
    $dstDir = Join-Path $runtimeDir 'codex'
    $dst = Join-Path $dstDir 'codex.exe'
    if (Test-Path -LiteralPath $dst) {
        Write-Log 'codex already present'
        return $true
    }
    $entry = $target.codex
    if ($null -eq $entry) { return $false }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('aiphoto-codex-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $archiveKind = [string]$entry.archive
    $archiveName = if ($archiveKind -eq 'tar.gz') { 'codex.tar.gz' } elseif ($archiveKind -eq 'zip') { 'codex.zip' } else { 'codex.exe' }
    $archive = Join-Path $tmp $archiveName
    try {
        Write-Log ('downloading Codex CLI ' + $entry.version + ' ...')
        if (!(Download-File $entry.url $archive)) { return $false }
        $hash = Get-Sha256 $archive
        if ($hash -ne $entry.sha256) {
            Write-Log ('codex sha256 mismatch: ' + $hash)
            return $false
        }
        $binary = $null
        if ($archiveKind -eq 'exe') {
            $binary = $archive
        } else {
            & tar.exe -xzf $archive -C $tmp 2>&1 | Out-Null
            if ($LASTEXITCODE -ne 0) {
                Write-Log 'tar extraction failed for codex'
                return $false
            }
            $found = Get-ChildItem -LiteralPath $tmp -Recurse -File | Where-Object { $_.Name -eq 'codex.exe' -or $_.Name -like 'codex*.exe' } | Select-Object -First 1
            if ($null -eq $found) {
                Write-Log 'codex binary not found in archive'
                return $false
            }
            $binary = $found.FullName
        }
        if (!(Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Force -Path $dstDir | Out-Null }
        if (Test-Path -LiteralPath $dst) { Remove-Item -Force -LiteralPath $dst -ErrorAction SilentlyContinue }
        Move-Item -LiteralPath $binary -Destination $dst
        return (Test-Path -LiteralPath $dst)
    } catch {
        Write-Log ('codex install error: ' + $_.Exception.Message)
        return $false
    } finally {
        Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
    }
}

function Get-WebView2Version {
    $keys = @(
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    )
    foreach ($key in $keys) {
        try {
            $value = (Get-ItemProperty -LiteralPath $key -ErrorAction Stop).pv
            if ($value -and $value -ne '0.0.0.0') { return [string]$value }
        } catch { }
    }
    return $null
}

function Install-WebView2 {
    $version = Get-WebView2Version
    if ($version) {
        Write-Log ('WebView2 already present: ' + $version)
        return $true
    }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('aiphoto-webview2-' + [Guid]::NewGuid().ToString('N') + '.exe')
    Write-Log 'WebView2 runtime missing, downloading Evergreen bootstrapper ...'
    try {
        if (!(Download-File 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' $tmp)) { return $false }
        $process = Start-Process -FilePath $tmp -ArgumentList '/silent', '/install' -Wait -PassThru
        Write-Log ('WebView2 bootstrapper exit code: ' + $process.ExitCode)
        Start-Sleep -Seconds 2
        return [bool](Get-WebView2Version)
    } catch {
        Write-Log ('WebView2 install error: ' + $_.Exception.Message)
        return $false
    } finally {
        Remove-Item -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
    }
}

if (!(Test-Path -LiteralPath $manifestPath)) {
    Write-Log ('manifest not found: ' + $manifestPath)
    Add-Report 'manifest' $false 'dependencies.json missing' ''
    $archKey = 'unknown'
    Save-Report
    exit 2
}

try {
    $manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestPath | ConvertFrom-Json
} catch {
    Write-Log ('could not read manifest: ' + $_.Exception.Message)
    Save-Report
    exit 2
}

if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { $archKey = 'windows-arm64' } else { $archKey = 'windows-x64' }
$target = $manifest.targets.$archKey
if ($null -eq $target) {
    Write-Log ('unsupported architecture: ' + $archKey)
    Add-Report 'target' $false ('unsupported architecture ' + $archKey) ''
    Save-Report
    exit 2
}

if (!(Test-Path -LiteralPath $runtimeDir)) { New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null }

$allOk = $true

# Check the actual desktop route, independently of any download-only override.
try {
    . (Join-Path $scriptDir 'codex-proxy.ps1')
    $route = Get-AIPhotoProxyConfig
    $probe = Test-AIPhotoProxy $route
    if (!$ProxyUrl -and $route.https -match '^https?://' -and !$route.bypass) { $ProxyUrl = $route.https }
    $summary = ('{0} {1} {2}' -f $probe.source,$probe.status,$probe.endpoint).Trim()
    Write-Log ('Codex proxy: ' + $summary)
    Add-Report 'codexProxy' ($probe.status -in @('direct','tunnel')) $summary ''
} catch {
    Add-Report 'codexProxy' $false 'check unavailable' ''
}

$pythonOk = Install-Python
if ($pythonOk) { Add-Report 'python' $true ('Python ' + $target.python.version) 'https://www.python.org/downloads/' }
else { Add-Report 'python' $false 'download or verification failed' 'https://www.python.org/downloads/'; $allOk = $false }

$codexOk = Install-Codex
if ($codexOk) { Add-Report 'codex' $true ('Codex CLI ' + $target.codex.version) 'https://github.com/openai/codex/releases' }
else { Add-Report 'codex' $false 'download or verification failed' 'https://github.com/openai/codex/releases'; $allOk = $false }

if (!$SkipWebView2) {
    $webviewOk = Install-WebView2
    if ($webviewOk) { Add-Report 'webview2' $true 'installed or already present' 'https://developer.microsoft.com/microsoft-edge/webview2/' }
    else { Add-Report 'webview2' $false 'missing; install the WebView2 Runtime manually' 'https://developer.microsoft.com/microsoft-edge/webview2/'; $allOk = $false }
}

Save-Report
Write-Log ('finished; allOk=' + $allOk + '; report=' + $reportPath)
if ($allOk) { exit 0 } else { exit 2 }
