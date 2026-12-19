// Node 单元测试：desktop-bridge.js 的原生目录适配器 / 配置 / 导出 / 首次运行跳转。
// 用 Node 文件系统实现与 Rust 命令同语义的 mock（native_stat / native_read_dir / ...）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(HERE, '..', 'bridge', 'desktop-bridge.js');
const bridgeSource = fs.readFileSync(BRIDGE, 'utf8');

function mimeFor(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  return { png: 'image/png', json: 'application/json', txt: 'text/plain;charset=utf-8' }[ext] || 'application/octet-stream';
}

function makeHarness(rootDir, options = {}) {
  const state = {
    boot: Object.assign({
      appVersion: '0.1.0', platform: 'windows', arch: 'x64', pathSeparator: '\\',
      config: { analysisMode: 'local', imageUrl: 'https://grsai.dakka.com.cn/v1/api/generate', imageKey: 'sk-image-secret' },
      setupCompleted: true, forceSetup: false, projectsRoot: rootDir, defaultProjectsRoot: rootDir,
      configFile: path.join(rootDir, 'cfg.json')
    }, options.boot || {}),
    savedConfig: null, ensured: 0, calls: [], toasts: [], prompts: [], replaced: null
  };
  const win = {
    location: { pathname: options.pathname || '/index.html', replace(target) { state.replaced = target; } },
    localStorage: (() => {
      const store = new Map();
      return { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
    })(),
    toast(message) { state.toasts.push(message); },
    confirm(message) { state.prompts.push(message); return !!options.confirmDownload; }
  };
  const dialog = {
    open: async () => (typeof options.pickResult === 'function' ? options.pickResult() : options.pickResult),
    save: async () => (typeof options.saveResult === 'function' ? options.saveResult() : options.saveResult)
  };
  const tauri = {
    core: {
      invoke: async (command, args = {}) => {
        state.calls.push([command, args]);
        switch (command) {
          case 'native_boot': return JSON.parse(JSON.stringify(state.boot));
          case 'native_ensure_backend': state.ensured += 1; return { ok: true };
          case 'native_chatgpt_status': return options.chatgptStatus || { loggedIn: false };
          case 'native_chatgpt_authorize': return options.authorize(state);
          case 'native_chatgpt_analyze': return options.analyze(args, state);
          case 'native_install_dependencies': return options.install(state);
          case 'native_stat': {
            try {
              const stat = await fsp.stat(args.path);
              return { exists: true, isDir: stat.isDirectory(), isFile: stat.isFile(), size: stat.size };
            } catch { return { exists: false, isDir: false, isFile: false, size: 0 }; }
          }
          case 'native_read_dir': {
            const entries = await fsp.readdir(args.path, { withFileTypes: true });
            return entries.map((entry) => {
              const full = path.join(args.path, entry.name);
              const stat = fs.statSync(full);
              return { name: entry.name, isDir: stat.isDirectory(), isFile: stat.isFile() };
            });
          }
          case 'native_mkdir': await fsp.mkdir(args.path, { recursive: true }); return null;
          case 'native_read_file': return fs.readFileSync(args.path).toString('base64');
          case 'native_write_file': {
            await fsp.mkdir(path.dirname(args.path), { recursive: true });
            await fsp.writeFile(args.path, Buffer.from(args.data || '', 'base64'));
            return null;
          }
          case 'native_save_config': state.savedConfig = JSON.parse(args.config); return { ok: true };
          case 'native_set_projects_root': state.boot.projectsRoot = args.path; fs.mkdirSync(args.path, { recursive: true }); return { ok: true };
          case 'native_close_ready': state.closedReady = (state.closedReady || 0) + 1; return null;
          default: throw new Error('unexpected command: ' + command);
        }
      }
    },
    event: {
      listen: async (name, handler) => { (state.listeners = state.listeners || {})[name] = handler; return () => {}; }
    },
    dialog
  };
  win.__TAURI__ = tauri;
  const factory = new Function('window', 'location', '__TAURI__', 'localStorage', 'toast', bridgeSource);
  factory(win, win.location, tauri, win.localStorage, win.toast);
  return { win, desktop: win.AIPhotoDesktop, state };
}

let tmpRoot;
before(() => { tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aiphoto-bridge-')); });
after(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

test('bootstrap reads desktop configuration and OAuth status without starting analysis dependencies', async () => {
  const rootDir = path.join(tmpRoot, 'boot');
  const { desktop, state, win } = makeHarness(rootDir, {
    chatgptStatus: { loggedIn: true, email: 'authorized@example.test' }
  });
  assert.equal(desktop.isDesktop, true);
  assert.equal(await desktop.bootstrap(), true);
  assert.equal(state.ensured, 0);
  assert.deepEqual(state.calls.map(([name]) => name), ['native_boot', 'native_chatgpt_status']);
  const config = desktop.loadConfigSync();
  assert.equal(config.analysisMode, 'local');
  assert.equal(config.imageKey, 'sk-image-secret');
  assert.equal(config.authLoggedIn, true);
  assert.equal(win.location.pathname, '/index.html');
});

test('a missing Codex runtime prompts once and retries the same analysis after download', async () => {
  const rootDir = path.join(tmpRoot, 'download');
  const { desktop, state } = makeHarness(rootDir, {
    confirmDownload: true,
    chatgptStatus: { loggedIn: true },
    analyze(args, state) {
      if (!state.installed) throw 'AIPHOTO_CODEX_MISSING';
      return { result: args.payload.images };
    },
    install(state) { state.installed = true; return { ok: true }; }
  });
  await desktop.bootstrap();
  const payload = { images: ['before', 'after'] };
  const result = await desktop.analyzeWithChatGpt('batch', payload);
  assert.deepEqual(result, { result: payload.images });
  assert.equal(state.prompts.length, 1);
  assert.match(state.prompts[0], /Codex CLI/);
  assert.deepEqual(state.calls.slice(-3), [
    ['native_chatgpt_analyze', { kind: 'batch', payload }],
    ['native_install_dependencies', {}],
    ['native_chatgpt_analyze', { kind: 'batch', payload }]
  ]);
  assert.equal(desktop.loadConfigSync().authLoggedIn, true);
});

test('browser authorization downloads a missing Codex runtime and retries authorization', async () => {
  const { desktop, state } = makeHarness(path.join(tmpRoot, 'auth-download'), {
    confirmDownload: true,
    authorize(state) {
      if (!state.installed) throw 'AIPHOTO_CODEX_MISSING';
      return { pending: true };
    },
    install(state) { state.installed = true; return { ok: true }; }
  });
  assert.deepEqual(await desktop.authorizeChatGpt(), { pending: true });
  assert.match(state.prompts[0], /浏览器授权需要 Codex CLI/);
  assert.deepEqual(state.calls.map(([name]) => name), [
    'native_chatgpt_authorize', 'native_install_dependencies', 'native_chatgpt_authorize'
  ]);
});

test('authorization errors are reported without attempting a different login path', async () => {
  const { desktop, state } = makeHarness(path.join(tmpRoot, 'auth-denied'), {
    authorize() { throw new Error('Codex 拒绝了授权或访问。'); }
  });
  await assert.rejects(desktop.authorizeChatGpt(), /拒绝了授权/);
  assert.deepEqual(state.calls.map(([name]) => name), ['native_chatgpt_authorize']);
  assert.equal(state.prompts.length, 0);
});

test('bootstrap redirects to setup.html on first run and stops initialization', async () => {
  const rootDir = path.join(tmpRoot, 'firstrun');
  const { desktop, state } = makeHarness(rootDir, { boot: { setupCompleted: false } });
  assert.equal(await desktop.bootstrap(), false);
  assert.equal(state.replaced, 'setup.html');
  assert.equal(state.ensured, 0, 'backend is not started before the wizard redirect');
});

test('saveConfig writes through Rust and keeps secrets out of localStorage', () => {
  const rootDir = path.join(tmpRoot, 'config');
  const { desktop, state, win } = makeHarness(rootDir);
  desktop.bootstrap();
  const config = { analysisMode: 'local', analysisKey: 'sk-analysis-secret', imageUrl: 'https://example.test/api', imageKey: 'sk-image-secret', imageModel: 'nano-banana-3' };
  desktop.saveConfig(config);
  assert.deepEqual(state.savedConfig, config);
  const mirror = JSON.parse(win.localStorage.getItem('aiphoto_api'));
  assert.equal(mirror.analysisKey, '');
  assert.equal(mirror.imageKey, '');
  assert.equal(mirror.imageUrl, 'https://example.test/api');
});

test('directory adapters implement the File System Access subset the prototype uses', async () => {
  const rootDir = path.join(tmpRoot, 'fs');
  fs.mkdirSync(rootDir, { recursive: true });
  const { desktop } = makeHarness(rootDir);
  await desktop.bootstrap();
  const root = desktop.dirHandle(rootDir);
  assert.equal(root.kind, 'directory');
  assert.equal(root.name, 'fs');
  assert.equal(await root.queryPermission({ mode: 'readwrite' }), 'granted');

  // missing entries throw DOM-style errors
  await assert.rejects(() => root.getFileHandle('missing.json'), (error) => error.name === 'NotFoundError');
  await assert.rejects(() => root.getDirectoryHandle('missing', {}), (error) => error.name === 'NotFoundError');

  // nested create + write
  const dir = await root.getDirectoryHandle('20261218-161500', { create: true });
  assert.equal(dir.path, path.join(rootDir, '20261218-161500'));
  assert.equal(dir.kind, 'directory');
  const generated = await dir.getDirectoryHandle('生成图', { create: true });
  assert.equal(generated.name, '生成图');
  const file = await dir.getFileHandle('项目.aiphoto.json', { create: true });
  const writer = await file.createWritable();
  await writer.write('{"format":"aiphoto-project"');
  const blob = new Blob(['{"version":2}']);
  await writer.write(blob);
  await writer.close();
  assert.equal(fs.readFileSync(path.join(rootDir, '20261218-161500', '项目.aiphoto.json'), 'utf8'), '{"format":"aiphoto-project"{"version":2}');

  // read back through getFile
  const read = await file.getFile();
  assert.equal(await read.text(), '{"format":"aiphoto-project"{"version":2}');
  assert.equal(read.name, '项目.aiphoto.json');
  assert.equal(read.type, 'application/json');

  // binary round trip
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255, 7]);
  const binary = await generated.getFileHandle('原图.png', { create: true });
  const bw = binary.createWritable();
  await bw.write(new Uint8Array(png));
  await bw.close();
  const back = new Uint8Array(await (await binary.getFile()).arrayBuffer());
  assert.deepEqual([...back], [...png]);

  // TypeMismatchError when the name exists with a different kind
  await assert.rejects(() => root.getFileHandle('20261218-161500', {}), (error) => error.name === 'TypeMismatchError');
  await assert.rejects(() => dir.getDirectoryHandle('项目.aiphoto.json', {}), (error) => error.name === 'TypeMismatchError');

  // values() iterates children as handles
  const names = [];
  for await (const entry of dir.values()) names.push(entry.kind + ':' + entry.name);
  assert.deepEqual(names.sort(), ['directory:生成图', 'file:项目.aiphoto.json']);

  // resolve() returns relative parts only for descendants
  assert.deepEqual(await root.resolve(dir), ['20261218-161500']);
  assert.equal(await root.resolve(desktop.dirHandle(path.join(tmpRoot, 'elsewhere'))), null);
  const sameFile = await root.getDirectoryHandle('20261218-161500', {}).then((d) => d.getFileHandle('项目.aiphoto.json'));
  assert.ok(file.isSameEntry(sameFile));
  assert.ok(root.isSameEntry(desktop.dirHandle(rootDir)));
  assert.equal(file.isSameEntry(sameFile) && root.isSameEntry(file), false);
});

test('showDirectoryPicker uses the native dialog and maps cancel to AbortError', async () => {
  const rootDir = path.join(tmpRoot, 'picker');
  const picked = path.join(tmpRoot, 'picked-folder');
  fs.mkdirSync(picked, { recursive: true });
  const a = makeHarness(rootDir, { pickResult: [picked] });
  await a.desktop.bootstrap();
  const handle = await a.win.showDirectoryPicker({ startIn: a.desktop.dirHandle(rootDir) });
  assert.equal(handle.kind, 'directory');
  assert.equal(handle.path, picked);
  assert.equal(handle.name, 'picked-folder');
  const pickedString = await a.win.showDirectoryPicker({});
  assert.equal(pickedString.path, picked, 'dialog plugin may return a plain string path');

  const b = makeHarness(path.join(tmpRoot, 'picker2'), { pickResult: null });
  await b.desktop.bootstrap();
  await assert.rejects(() => b.win.showDirectoryPicker({}), (error) => error.name === 'AbortError');
});

test('saveBlob opens the native save dialog and writes bytes; cancel writes nothing', async () => {
  const rootDir = path.join(tmpRoot, 'export');
  fs.mkdirSync(rootDir, { recursive: true });
  const target = path.join(tmpRoot, '导出', '合并结果.png');
  const a = makeHarness(rootDir, { saveResult: target });
  await a.desktop.bootstrap();
  await a.desktop.saveBlob(new Blob([new Uint8Array([1, 2, 3, 4])]), '合并结果.png');
  assert.deepEqual([...fs.readFileSync(target)], [1, 2, 3, 4]);
  assert.ok(a.state.toasts.some((message) => message.includes('已导出到')));

  const b = makeHarness(rootDir, { saveResult: null });
  await b.desktop.bootstrap();
  await b.desktop.saveBlob(new Blob([new Uint8Array([9])]), 'x.png');
  assert.equal(fs.existsSync(path.join(rootDir, 'x.png')), false);
  assert.equal(b.state.toasts.length, 0);
});

test('rememberRoot persists the chosen folder via Rust', async () => {
  const rootDir = path.join(tmpRoot, 'remember');
  const next = path.join(tmpRoot, 'next-root');
  fs.mkdirSync(next, { recursive: true });
  const { desktop, state } = makeHarness(rootDir);
  await desktop.bootstrap();
  desktop.rememberRoot(desktop.dirHandle(next));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(state.boot.projectsRoot, next);
  assert.equal(desktop.defaultRootHandle().path, next);
  assert.equal(desktop.folderLabel(desktop.dirHandle(next)), next);
});

test('path helpers cover Windows separators and case-insensitive resolve', () => {
  const rootDir = path.join(tmpRoot, 'paths');
  const { desktop } = makeHarness(rootDir);
  const { joinPath, relativeParts, baseName, trimTrailing } = desktop._internal;
  assert.equal(joinPath('C:\\Users\\Admin\\Pictures\\AIPhotoEditing', '20261218'), 'C:\\Users\\Admin\\Pictures\\AIPhotoEditing\\20261218');
  assert.equal(joinPath('C:\\', 'x'), 'C:\\x');
  assert.deepEqual(relativeParts('C:\\Users\\Admin', 'c:\\users\\admin\\project\\sub'), ['project', 'sub']);
  assert.equal(relativeParts('C:\\Users\\Admin', 'C:\\Users\\Administrator'), null);
  assert.equal(baseName('C:\\Users\\Admin\\AIPhotoEditing'), 'AIPhotoEditing');
  assert.equal(trimTrailing('/Users/me/Pictures/AIPhotoEditing/'), '/Users/me/Pictures/AIPhotoEditing');
});

test('window close waits for the page save before acknowledging the shell', async () => {
  const rootDir = path.join(tmpRoot, 'close-guard');
  fs.mkdirSync(rootDir, { recursive: true });
  const { win, state } = makeHarness(rootDir);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const listener = state.listeners && state.listeners['aiphoto-save-before-close'];
  assert.equal(typeof listener, 'function', 'close guard subscribes to the native close event');
  const order = [];
  let finishSave;
  win.AIPhotoSaveBeforeClose = () => new Promise((resolve) => {
    order.push('save-start');
    finishSave = () => { order.push('save-done'); resolve(); };
  });
  listener({ event: 'aiphoto-save-before-close', payload: null });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ['save-start'], 'save starts before the shell is told to close');
  assert.equal(state.closedReady || 0, 0, 'window is not released while the save is still running');
  finishSave();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ['save-start', 'save-done']);
  assert.equal(state.closedReady, 1, 'native_close_ready runs only after the save resolves');

  delete win.AIPhotoSaveBeforeClose;
  listener({ event: 'aiphoto-save-before-close', payload: null });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state.closedReady, 2, 'close still proceeds when the page exposes no save hook');
});
