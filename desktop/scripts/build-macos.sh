#!/bin/sh
# AI 图层工作台 · macOS 桌面版构建脚本（.app / .dmg / .pkg）
#
# 用法（在 desktop 目录下）：
#   sh scripts/build-macos.sh both        # 联网精简版 + 完整版
#   sh scripts/build-macos.sh slim
#   sh scripts/build-macos.sh full
#
# 前置条件：macOS（Xcode Command Line Tools：clang / pkgbuild / productbuild）、Node.js 18+、
#          Rust stable（aarch64-apple-darwin 或 x86_64-apple-darwin）、python3。
# 产物复制到 desktop/dist/：
#   AIPhotoEditing-<version>-macos-<arch>-slim.dmg / -slim.pkg
#   AIPhotoEditing-<version>-macos-<arch>-full.dmg / -full.pkg
#
# 说明：macOS 的 .dmg 无法在安装时执行脚本，精简版首次启动向导里可一键下载缺失组件；
#       .pkg 的 postinstall 会按当前登录用户下载缺少的运行时（安装时联网，与 Windows 精简版一致）。
set -eu

DESKTOP="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DESKTOP"

EDITION="${1:-both}"
FORMAT="${2:-all}"
case "$FORMAT" in
  pkg) BUNDLES="app" ;;
  all) BUNDLES="app,dmg" ;;
  *) echo "unsupported installer format: $FORMAT" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  arm64) ARCH_LABEL="arm64"; TARGET_KEY="macos-arm64" ;;
  x86_64) ARCH_LABEL="x64"; TARGET_KEY="macos-x64" ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

VERSION="$(node -e 'console.log(require("./src-tauri/tauri.conf.json").version)')"
DIST="$DESKTOP/dist"
RUNTIME="$DESKTOP/src-tauri/resources/runtime"
mkdir -p "$DIST"

if [ ! -d node_modules/@tauri-apps/cli ]; then
  if [ -f package-lock.json ]; then npm ci; else npm install; fi
fi

build_one() {
  NAME="$1"
  if [ "$NAME" = "slim" ]; then
    rm -rf "$RUNTIME"
    node prepare.js
    npx tauri build --bundles "$BUNDLES"
  else
    python3 scripts/fetch-deps.py --target "$TARGET_KEY"
    node prepare.js
    npx tauri build --bundles "$BUNDLES"
  fi
  APP="src-tauri/target/release/bundle/macos/AI 图层工作台.app"
  SLUG="macos-$ARCH_LABEL-$NAME"
  if [ "$FORMAT" = "all" ]; then
    DMG="$(ls -t src-tauri/target/release/bundle/dmg/*.dmg | head -n 1)"
    cp "$DMG" "$DIST/AIPhotoEditing-$VERSION-$SLUG.dmg"
  fi
  sh scripts/package-macos-pkg.sh "$APP" "$DIST/AIPhotoEditing-$VERSION-$SLUG.pkg"
  for f in "$DIST"/AIPhotoEditing-"$VERSION"-"$SLUG".*; do
    [ -f "$f" ] && echo "artifact: $f ($(du -h "$f" | cut -f1)) sha256=$(shasum -a 256 "$f" | cut -d' ' -f1)"
  done
}

if [ "$EDITION" = "slim" ] || [ "$EDITION" = "both" ]; then build_one slim; fi
if [ "$EDITION" = "full" ] || [ "$EDITION" = "both" ]; then build_one full; fi
echo "done."
