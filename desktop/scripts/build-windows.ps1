# AI 图层工作台 · Windows 桌面版构建脚本（NSIS 安装包）
#
# 用法（在 desktop 目录下）：
#   powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1 -Edition both
#   powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1 -Edition slim
#   powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1 -Edition full
#
# 前置条件：Node.js 18+、Rust 稳定版（MSVC 工具链 + WebView2 开发组件）、Python 3.10+。
# 产物复制到 desktop\dist\：
#   AIPhotoEditing-<version>-windows-x64-slim-setup.exe   （联网精简版：安装时下载 Python / Codex / WebView2）
#   AIPhotoEditing-<version>-windows-x64-full-setup.exe   （完整版：随包携带 Python + Codex + WebView2 离线安装器）
param(
    [ValidateSet('slim', 'full', 'both')][string]$Edition = 'both',
    [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'
$Desktop = Split-Path -Parent $PSScriptRoot
Set-Location $Desktop

function Invoke-Checked([string]$label, [scriptblock]$action) {
    Write-Host "==> $label"
    & $action
    if ($LASTEXITCODE -ne 0) { throw "$label failed (exit $LASTEXITCODE)" }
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
New-Item -ItemType Directory -Force -Path $dist | Out-Null

function Build-One([string]$name) {
    if ($name -eq 'slim') {
        # 精简版不能夹带完整版的 runtime
        if (Test-Path $runtime) { Remove-Item -Recurse -Force $runtime }
        Invoke-Checked 'prepare frontend (slim)' { node prepare.js }
        Invoke-Checked 'tauri build (slim)' { npx tauri build --bundles nsis }
    } else {
        Invoke-Checked 'fetch pinned runtime (full)' { python scripts\fetch-deps.py --target windows-x64 }
        Invoke-Checked 'prepare frontend (full)' { node prepare.js }
        Invoke-Checked 'tauri build (full)' { npx tauri build --bundles nsis --config src-tauri/tauri.full.conf.json }
    }
    $candidate = Get-ChildItem 'src-tauri\target\release\bundle\nsis\*.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $candidate) { throw "installer not found after $name build" }
    $outName = "AIPhotoEditing-$version-windows-x64-$name-setup.exe"
    Copy-Item $candidate.FullName (Join-Path $dist $outName) -Force
    $hash = (Get-FileHash -Algorithm SHA256 (Join-Path $dist $outName)).Hash.ToLowerInvariant()
    Write-Host ("artifact: dist\{0}  ({1:N1} MB)  sha256={2}" -f $outName, ((Get-Item (Join-Path $dist $outName)).Length / 1MB), $hash)
}

if ($Edition -eq 'slim' -or $Edition -eq 'both') { Build-One 'slim' }
if ($Edition -eq 'full' -or $Edition -eq 'both') { Build-One 'full' }
Write-Host 'done.'
