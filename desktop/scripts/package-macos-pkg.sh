#!/bin/sh
# 把已构建的 .app 打成可执行安装后脚本的 .pkg（仅限 macOS，需 Xcode CLT 的 pkgbuild / productbuild）
#
# 用法: sh scripts/package-macos-pkg.sh <path/to/AI 图层工作台.app> <out.pkg>
#
# 精简版：postinstall 以控制台的登录用户为准，把 Python / Codex 下载到
#         ~/Library/Application Support/com.aiphoto.workbench/runtime （与桌面壳 app_data_dir 一致）
# 完整版：app 的 Contents/Resources/runtime 已随包携带，postinstall 直接跳过。
set -eu

APP="${1:?app path required}"
OUT="${2:?output pkg required}"
DESKTOP="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -e 'console.log(require("./src-tauri/tauri.conf.json").version)')"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/aiphoto-pkg.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/root/Applications" "$WORK/scripts"
cp -R "$APP" "$WORK/root/Applications/"
cp "$DESKTOP/installer/macos/pkg-postinstall" "$WORK/scripts/postinstall"
chmod 755 "$WORK/scripts/postinstall"
# 渲染后的 install-dependencies.sh 已在构建前由 prepare.js 放进 src-tauri/resources/installer
cp "$DESKTOP/src-tauri/resources/installer/install-dependencies.sh" "$WORK/scripts/install-dependencies.sh"
chmod 755 "$WORK/scripts/install-dependencies.sh"

pkgbuild --root "$WORK/root" --identifier com.aiphoto.workbench --version "$VERSION" \
  --scripts "$WORK/scripts" --install-location "/" "$WORK/aiphoto-component.pkg"
mkdir -p "$(dirname "$OUT")"
productbuild --package "$WORK/aiphoto-component.pkg" "$OUT"
echo "pkg written: $OUT"
