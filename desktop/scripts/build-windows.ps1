# AI 图层工作台 · Windows 桌面版构建脚本
#
# 用法（在 desktop 目录下）：
#   powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1 -Edition both
#   powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1 -Edition slim
#   powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1 -Edition full
#
# 前置条件：Node.js 18+、Rust 稳定版（MSVC 工具链 + WebView2 开发组件）、Python 3.10+。
#
# 每个版本（slim / full）产出三种 Windows 分发形式，复制到 desktop\dist\：
#   AIPhotoEditing-<version>-windows-x64-<edition>-setup.exe   NSIS 安装包（默认双击安装）
#   AIPhotoEditing-<version>-windows-x64-<edition>.msi          MSI 安装包（Windows Installer，WiX）
#   AIPhotoEditing-<version>-windows-x64-<edition>-portable.zip 便携版（解压后直接运行 aiphoto-workbench.exe，不经过任何安装器）
#
# 为什么给三种：NSIS 安装包启动时要把临时文件解到 %TEMP%，少数用户电脑的 TEMP 目录不可写
# （或被杀软/受控文件夹访问拦截）就会报 “NSIS Error: Error writing temporary file”。
# NSIS setup.exe 是主要发行包。MSI 和便携 ZIP 可用于安装器解压受限的电脑。
param(
    [ValidateSet('slim', 'full', 'both')][string]$Edition = 'both',
    [switch]$SkipInstall,
    [switch]$PrimaryOnly
)

$ErrorActionPreference = 'Stop'
$Desktop = Split-Path -Parent $PSScriptRoot
Set-Location $Desktop

function Invoke-Checked([string]$label, [scriptblock]$action) {
    Write-Host "==> $label"
    & $action
    if ($LASTEXITCODE -ne 0) { throw "$label failed (exit $LASTEXITCODE)" }
}

function Publish-Artifact([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { Write-Warning "artifact missing: $path"; return }
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
    Write-Host ("artifact: dist\{0}  ({1:N1} MB)  sha256={2}" -f (Split-Path -Leaf $path), ((Get-Item -LiteralPath $path).Length / 1MB), $hash)
}

foreach ($tool in 'node', 'npx', 'cargo', 'rustc', 'python') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "missing required tool '$tool'. Install Node.js, Rust (MSVC toolchain) and Python first."
    }
}

if (-not $SkipInstall -and -not (Test-Path 'node_modules\@tauri-apps\cli')) {
    if (Test-Path 'package-lock.json') { Invoke-Checked 'npm ci' { npm ci } } else { Invoke-Checked 'npm install' { npm install } }
}

$conf = Get-Content -Raw -Encoding UTF8 'src-tauri\tauri.conf.json' | ConvertFrom-Json
$version = $conf.version
$dist = Join-Path $Desktop 'dist'
$runtime = Join-Path $Desktop 'src-tauri\resources\runtime'
$release = Join-Path $Desktop 'src-tauri\target\release'
New-Item -ItemType Directory -Force -Path $dist | Out-Null

function Build-One([string]$name) {
    $bundles = if ($PrimaryOnly) { 'nsis' } else { 'nsis,msi' }
    if ($name -eq 'slim') {
        # 精简版不能夹带完整版的 runtime
        if (Test-Path $runtime) { Remove-Item -Recurse -Force $runtime }
        Invoke-Checked 'prepare frontend (slim)' { node prepare.js }
        Invoke-Checked "tauri build (slim: $bundles)" { npx tauri build --bundles $bundles }
    } else {
        Invoke-Checked 'fetch pinned runtime (full)' { python scripts\fetch-deps.py --target windows-x64 }
        Invoke-Checked 'prepare frontend (full)' { node prepare.js }
        Invoke-Checked "tauri build (full: $bundles)" { npx tauri build --bundles $bundles --config src-tauri/tauri.full.conf.json }
    }

    $prefix = "AIPhotoEditing-$version-windows-x64-$name"

    # 1) NSIS setup exe
    $nsis = Get-ChildItem 'src-tauri\target\release\bundle\nsis\*.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $nsis) { throw "NSIS installer not found after $name build" }
    Copy-Item $nsis.FullName (Join-Path $dist "$prefix-setup.exe") -Force
    Publish-Artifact (Join-Path $dist "$prefix-setup.exe")
    if ($PrimaryOnly) { return }

    # 2) MSI installer (WiX)
    $msi = Get-ChildItem 'src-tauri\target\release\bundle\msi\*.msi' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($msi) {
        Copy-Item $msi.FullName (Join-Path $dist "$prefix.msi") -Force
        Publish-Artifact (Join-Path $dist "$prefix.msi")
    } else {
        Write-Warning "MSI not found after $name build (continuing with NSIS + portable zip)"
    }

    # 3) Portable ZIP：exe + resources（与安装后的目录布局一致；不经过任何安装器）
    $appExe = Join-Path $release 'aiphoto-workbench.exe'
    if (-not (Test-Path -LiteralPath $appExe)) { throw "built executable not found: $appExe" }
    $portableDir = Join-Path $dist "$prefix-portable"
    if (Test-Path -LiteralPath $portableDir) { Remove-Item -Recurse -Force -LiteralPath $portableDir }
    New-Item -ItemType Directory -Force -Path $portableDir | Out-Null
    Copy-Item $appExe (Join-Path $portableDir 'aiphoto-workbench.exe') -Force
    # 运行时可能需要的同目录 DLL（如 WebView2Loader）
    Get-ChildItem -Path $release -Filter '*.dll' -File -ErrorAction SilentlyContinue | Copy-Item -Destination $portableDir -Force
    $resources = Join-Path $Desktop 'src-tauri\resources'
    if (Test-Path -LiteralPath $resources) {
        $portableResources = Join-Path $portableDir 'resources'
        New-Item -ItemType Directory -Force -Path $portableResources | Out-Null
        foreach ($item in Get-ChildItem -LiteralPath $resources -Force) {
            Copy-Item -LiteralPath $item.FullName -Destination $portableResources -Recurse -Force
        }
    }
    $zipPath = Join-Path $dist "$prefix-portable.zip"
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -Force -LiteralPath $zipPath }
    Compress-Archive -Path (Join-Path $portableDir '*') -DestinationPath $zipPath -CompressionLevel Optimal
    Remove-Item -Recurse -Force -LiteralPath $portableDir
    Publish-Artifact $zipPath
}

if ($Edition -eq 'slim' -or $Edition -eq 'both') { Build-One 'slim' }
if ($Edition -eq 'full' -or $Edition -eq 'both') { Build-One 'full' }
Write-Host 'done.'
