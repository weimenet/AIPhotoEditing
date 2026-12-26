#!/usr/bin/env node
/* AI 图层工作台 · 桌面版构建前准备
 *
 * 把仓库里的原型（prototype-v1）整理成桌面壳可直接加载的前端（app/），并同步
 * 需要随安装包发布的资源（本机授权服务脚本、安装期依赖安装脚本与锁定清单）。
 *
 *   node prepare.js          # 必跑：每次 tauri dev / tauri build 之前
 *
 * 不修改 prototype-v1 源文件；prototype-v1 里所有桌面分支都以 window.AIPhotoDesktop 为开关，
 * 浏览器直接打开时仍保持原有行为。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DESKTOP = __dirname;
const ROOT = path.resolve(DESKTOP, '..');
const PROTOTYPE = path.join(ROOT, 'prototype-v1');
const APP = path.join(DESKTOP, 'app');
const RESOURCES = path.join(DESKTOP, 'src-tauri', 'resources');
const VENDOR = path.join(DESKTOP, 'vendor');

function fail(message) {
  console.error('[prepare] ' + message);
  process.exit(1);
}

function read(file) {
  if (!fs.existsSync(file)) fail('missing file: ' + file);
  return fs.readFileSync(file, 'utf8');
}

function replaceOnce(text, search, replacement, label) {
  const first = text.indexOf(search);
  if (first < 0) fail('pattern not found while preparing index.html: ' + label);
  if (text.indexOf(search, first + search.length) >= 0) fail('pattern is ambiguous while preparing index.html: ' + label);
  return text.slice(0, first) + replacement + text.slice(first + search.length);
}

function copyFile(from, to) {
  if (!fs.existsSync(from)) fail('missing file: ' + from);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function main() {
  // 1) app/ 前端：每次重建，避免残留旧文件
  fs.rmSync(APP, { recursive: true, force: true });
  fs.mkdirSync(path.join(APP, 'vendor'), { recursive: true });

  const sourceHtml = read(path.join(PROTOTYPE, 'index.html'));
  let html = sourceHtml;

  // 1.1 把 CDN 脚本改成本地 vendor 文件（离线导出 ZIP / PSD、离线标注可用）
  html = replaceOnce(
    html,
    '<script src="https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js"></script>',
    '<script src="vendor/jszip.min.js"></script>',
    'jszip cdn tag'
  );
  html = replaceOnce(
    html,
    '<script src="https://cdn.jsdelivr.net/npm/ag-psd@34.2.6/dist/bundle.js"></script>',
    '<script src="vendor/ag-psd.js"></script>',
    'ag-psd cdn tag'
  );
  html = replaceOnce(
    html,
    '<script src="https://cdn.jsdelivr.net/npm/konva@10.14.0/konva.min.js"></script>',
    '<script src="vendor/konva.min.js"></script>',
    'konva cdn tag'
  );

  // 1.2 在页面最前面注入桌面桥接（必须在原型主脚本之前执行）
  html = replaceOnce(
    html,
    '<title>AI 图层工作台 · 第一版</title>',
    '<title>AI 图层工作台</title>\n<script src="desktop-bridge.js"></script>',
    'title tag'
  );
  // 若原型缺少 bootWorkbench 包装，说明还没应用桌面补丁
  if (html.indexOf('bootWorkbench') < 0) {
    fail('prototype-v1/index.html has not been patched for the desktop bridge (bootWorkbench missing).');
  }
  fs.writeFileSync(path.join(APP, 'index.html'), html, 'utf8');
  const localScripts = [...sourceHtml.matchAll(/<script\s+src=["']([A-Za-z0-9][A-Za-z0-9._-]*\.js)["']/g)].map(match => match[1]);
  for (const name of new Set(localScripts)) {
    copyFile(path.join(PROTOTYPE, name), path.join(APP, name));
  }

  // 1.3 vendor 库（由 scripts/fetch-deps.py --vendor 下载并按 sha256 校验）
  const manifest = JSON.parse(read(path.join(DESKTOP, 'config', 'dependencies.json')));
  for (const [name, entry] of Object.entries(manifest.vendor)) {
    const source = path.join(VENDOR, entry.target);
    if (!fs.existsSync(source)) fail(`vendor/${entry.target} is missing — run: python scripts/fetch-deps.py --vendor`);
    copyFile(source, path.join(APP, 'vendor', entry.target));
  }

  // 1.4 桥接脚本与安装向导页面
  copyFile(path.join(DESKTOP, 'bridge', 'desktop-bridge.js'), path.join(APP, 'desktop-bridge.js'));
  for (const name of ['setup.html', 'setup.css', 'setup.js']) {
    copyFile(path.join(DESKTOP, 'setup', name), path.join(APP, name));
  }

  // 2) 随包资源：本机授权服务脚本（单一来源：prototype-v1/auth_service.py）
  copyFile(path.join(PROTOTYPE, 'auth_service.py'), path.join(RESOURCES, 'backend', 'auth_service.py'));

  // 3) 安装期脚本 + 锁定清单（Windows NSIS 钩子 / 应用内「重新下载」/ macOS 安装后脚本共用）
  const installer = path.join(RESOURCES, 'installer');
  fs.mkdirSync(installer, { recursive: true });
  copyFile(path.join(DESKTOP, 'installer', 'windows', 'install-dependencies.ps1'), path.join(installer, 'install-dependencies.ps1'));
  copyFile(path.join(DESKTOP, 'installer', 'windows', 'codex-proxy.ps1'), path.join(installer, 'codex-proxy.ps1'));
  fs.writeFileSync(path.join(installer, 'dependencies.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  // 4) 生成 macOS 脚本（把清单里的版本 / URL / sha256 写进脚本模板）
  const template = read(path.join(DESKTOP, 'installer', 'macos', 'install-dependencies.sh.in'));
  const arm = manifest.targets['macos-arm64'];
  const x64 = manifest.targets['macos-x64'];
  const replacements = {
    '@@PY_VERSION@@': arm.python.version,
    '@@CODEX_VERSION@@': arm.codex.version,
    '@@PY_ARM64_URL@@': arm.python.url,
    '@@PY_ARM64_SHA@@': arm.python.sha256,
    '@@PY_X64_URL@@': x64.python.url,
    '@@PY_X64_SHA@@': x64.python.sha256,
    '@@CODEX_ARM64_URL@@': arm.codex.url,
    '@@CODEX_ARM64_SHA@@': arm.codex.sha256,
    '@@CODEX_X64_URL@@': x64.codex.url,
    '@@CODEX_X64_SHA@@': x64.codex.sha256
  };
  let macScript = template;
  for (const [key, value] of Object.entries(replacements)) {
    if (macScript.indexOf(key) < 0) fail('macOS installer template is missing placeholder ' + key);
    macScript = macScript.split(key).join(value);
  }
  if (macScript.indexOf('@@') >= 0) fail('unreplaced placeholder remains in macOS installer script');
  const macOut = path.join(installer, 'install-dependencies.sh');
  fs.writeFileSync(macOut, macScript, { encoding: 'utf8', mode: 0o755 });
  try { fs.chmodSync(macOut, 0o755); } catch (error) { /* Windows 上忽略 */ }

  // 5) 报告
  const list = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else list.push(path.relative(DESKTOP, full));
    }
  })(APP);
  console.log('[prepare] app/ ready: ' + list.length + ' files -> ' + APP);
  for (const file of list) console.log('  app/' + file.split(path.sep).join('/'));
  console.log('[prepare] resources/backend + resources/installer synced');
  console.log('[prepare] done');
}

main();
