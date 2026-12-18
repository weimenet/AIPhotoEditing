// 无头 Chrome 集成测试：在真实浏览器里加载 prepare 后的 app/index.html，
// 注入与 Rust 命令同语义的 window.__TAURI__ mock（内存文件系统），验证：
//   Phase A 主页面：桌面桥接启动 → 导入图片 → 保存项目（原图/清单落进“原生”目录）→
//                   新建空项目 → 从项目文件夹重新打开 → 导出文件走保存对话框。
//   Phase B 安装向导：首次运行 index.html → 自动跳转 setup.html → 逐步点击到完成 →
//                   走 native_finish_setup → 回到 index.html 正常初始化。
//
// 运行：node tests/chrome-integration.mjs   （需要本机 Chrome；可用 CHROME_PATH 覆盖）
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..', 'app');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DEBUG_PORT = Number(process.env.CHROME_DEBUG_PORT || 9333);
const SCREENSHOT_DIR = path.resolve(HERE, '..', '.cache', 'screenshots');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
function check(condition, message, extra) {
  results.push({ ok: !!condition, message });
  console.log((condition ? 'PASS ' : 'FAIL ') + message + (extra !== undefined ? '  ' + JSON.stringify(extra) : ''));
}
function fatal(message, detail) {
  console.error('FATAL ' + message + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''));
  process.exitCode = 1;
}

// ───────────────────────── 浏览器内的 mock（会被序列化注入） ─────────────────────────
function mockInstaller() {
  if (window.__AIPHOTO_MOCK__) return;
  window.__AIPHOTO_MOCK__ = true;
  const params = new URLSearchParams(location.search);
  let persistedDone = false;
  let persistedConfig = null;
  try { persistedDone = localStorage.getItem('__mockSetupCompleted') === '1'; } catch (error) { /* ignore */ }
  try { persistedConfig = JSON.parse(localStorage.getItem('__mockConfig') || 'null'); } catch (error) { /* ignore */ }
  const BOOT = {
    appVersion: '0.1.0', platform: 'macos', arch: 'arm64', pathSeparator: '/',
    config: persistedConfig || { analysisMode: 'key' },
    setupCompleted: persistedDone || params.get('mockready') === '1',
    forceSetup: false, firstRun: false,
    projectsRoot: (function () { try { return localStorage.getItem('__mockProjectsRoot') || '/mock/Pictures/AIPhotoEditing'; } catch (error) { return '/mock/Pictures/AIPhotoEditing'; } })(),
    defaultProjectsRoot: '/mock/Pictures/AIPhotoEditing',
    projectsRootError: null, configFile: '/mock/config.json'
  };

  function norm(p) {
    let s = String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/');
    if (s.length > 1) s = s.replace(/\/+$/, '');
    return s || '/';
  }
  function dirname(p) {
    const s = norm(p);
    const i = s.lastIndexOf('/');
    return i <= 0 ? '/' : s.slice(0, i);
  }
  function b64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function unb64(text) {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  const m = {
    files: new Map(), dirs: new Set(['/', '/mock', '/mock/Pictures', '/mock/Pictures/AIPhotoEditing']),
    calls: [], opened: [], savedConfig: null, finishCalls: 0, pickResult: null, saveResult: null
  };
  function ensureParents(p) {
    let d = dirname(p);
    while (d && !m.dirs.has(d)) {
      m.dirs.add(d);
      if (d === '/') break;
      d = dirname(d);
    }
  }

  async function invoke(command, args) {
    args = args || {};
    m.calls.push([command, JSON.stringify(args).slice(0, 180)]);
    switch (command) {
      case 'native_boot': return JSON.parse(JSON.stringify(BOOT));
      case 'native_ensure_backend': return { ok: false, error: '集成测试未启动本机授权服务' };
      case 'native_check_dependencies': return {
        platform: 'macos', pythonReady: true, codexDetected: false,
        items: [
          { id: 'python', label: 'Python 运行时', detail: '用于启动本机授权与模型代理服务。', ok: true, version: 'Python 3.12.16', path: '/runtime/python/bin/python3', required: false, manualUrl: 'https://www.python.org/downloads/', manualHint: '' },
          { id: 'codex', label: 'Codex CLI', detail: '用于 ChatGPT 账号授权。', ok: false, version: null, path: null, required: false, manualUrl: 'https://github.com/openai/codex/releases', manualHint: '手动安装后点击重新检测。' },
          { id: 'backend', label: '本机授权服务脚本', detail: 'auth_service.py', ok: true, version: null, path: '/installer/backend/auth_service.py', required: true, manualUrl: '', manualHint: '' }
        ]
      };
      case 'native_install_dependencies': return { ok: true, stdout: 'mock' };
      case 'native_stat': {
        const p = norm(args.path);
        return { exists: m.dirs.has(p) || m.files.has(p), isDir: m.dirs.has(p), isFile: m.files.has(p), size: m.files.has(p) ? m.files.get(p).bytes.length : 0 };
      }
      case 'native_read_dir': {
        const d = norm(args.path);
        if (!m.dirs.has(d)) throw new Error('AIPHOTO_NOT_FOUND');
        const children = new Map();
        const prefix = d === '/' ? '/' : d + '/';
        m.dirs.forEach((k) => {
          if (k === d || k.indexOf(prefix) !== 0) return;
          const rest = k.slice(prefix.length);
          if (rest) { const seg = rest.split('/')[0]; if (!children.has(seg)) children.set(seg, { name: seg, isDir: true, isFile: false }); }
        });
        m.files.forEach((v, k) => {
          if (k.indexOf(prefix) !== 0) return;
          const rest = k.slice(prefix.length);
          if (rest) { const seg = rest.split('/')[0]; if (!children.has(seg)) children.set(seg, { name: seg, isDir: false, isFile: true }); }
        });
        return Array.from(children.values());
      }
      case 'native_mkdir': {
        const p = norm(args.path);
        if (m.files.has(p)) throw new Error('AIPHOTO_ALREADY_EXISTS');
        m.dirs.add(p);
        ensureParents(p);
        return null;
      }
      case 'native_read_file': {
        const p = norm(args.path);
        if (!m.files.has(p)) throw new Error('AIPHOTO_NOT_FOUND');
        return b64(m.files.get(p).bytes);
      }
      case 'native_write_file': {
        const p = norm(args.path);
        if (m.dirs.has(p)) throw new Error('AIPHOTO_IO: is a directory');
        ensureParents(p);
        m.files.set(p, { bytes: unb64(args.data || ''), mtime: Date.now() });
        return null;
      }
      case 'native_save_config': {
        m.savedConfig = JSON.parse(args.config); BOOT.config = JSON.parse(args.config);
        try { localStorage.setItem('__mockConfig', args.config); } catch (error) { /* ignore */ }
        return { ok: true };
      }
      case 'native_set_projects_root': {
        const p = norm(args.path); m.dirs.add(p); ensureParents(p); BOOT.projectsRoot = p;
        return { ok: true, projectsRoot: p };
      }
      case 'native_reset_projects_root': BOOT.projectsRoot = BOOT.defaultProjectsRoot; return { ok: true, projectsRoot: BOOT.projectsRoot };
      case 'native_finish_setup': {
        if (args.config) {
          BOOT.config = JSON.parse(args.config); m.savedConfig = BOOT.config;
          try { localStorage.setItem('__mockConfig', args.config); } catch (error) { /* ignore */ }
        }
        if (args.projectsRoot) { BOOT.projectsRoot = args.projectsRoot; try { localStorage.setItem('__mockProjectsRoot', args.projectsRoot); } catch (error) { /* ignore */ } }
        BOOT.setupCompleted = true; m.finishCalls += 1;
        try { localStorage.setItem('__mockSetupCompleted', '1'); localStorage.setItem('__mockFinishCalls', String((parseInt(localStorage.getItem('__mockFinishCalls') || '0', 10)) + 1)); } catch (error) { /* ignore */ }
        return { ok: true };
      }
      default: throw new Error('unexpected command: ' + command);
    }
  }

  window.__mock = m;
  window.__TAURI__ = {
    core: { invoke: invoke },
    dialog: {
      open: async () => m.pickResult,
      save: async () => m.saveResult
    },
    opener: { openUrl: async (url) => { m.opened.push(url); } }
  };
}

// ───────────────────────── 极简 CDP 客户端 ─────────────────────────
class CDP {
  constructor(url) {
    this.url = url; this.id = 0; this.pending = new Map(); this.events = []; this.ws = null;
  }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (event) => reject(new Error('websocket error: ' + (event.message || 'unknown'))), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || JSON.stringify(message.error)));
        else pending.resolve(message.result);
      } else {
        this.events.push(message);
      }
    });
  }
  send(method, params = {}, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('CDP timeout: ' + method));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, awaitPromise = true) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error('evaluate failed: ' + (details.exception && (details.exception.description || details.exception.value) || details.text));
    }
    return result.result && result.result.value;
  }
  async waitFor(expression, timeoutMs = 15000) {
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeoutMs) {
      try {
        if (await this.evaluate(expression)) return true;
      } catch (error) { lastError = error; }
      await sleep(120);
    }
    throw new Error('waitFor timeout: ' + expression + (lastError ? ' :: ' + lastError.message : ''));
  }
}

// ───────────────────────── 静态服务器 ─────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.json': 'application/json' };
function startServer() {
  const server = http.createServer((request, response) => {
    try {
      const urlPath = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const file = path.resolve(APP, relative);
      if (!file.startsWith(APP)) { response.statusCode = 403; response.end('forbidden'); return; }
      const data = fs.readFileSync(file);
      response.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
      response.end(data);
    } catch (error) { response.statusCode = 404; response.end('not found'); }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function launchChrome(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--disable-extensions', '--disable-background-networking', '--hide-scrollbars', '--window-size=1440,900',
    'about:blank'
  ];
  const child = spawn(CHROME, args, { stdio: 'ignore', windowsHide: true });
  child.on('error', (error) => fatal('chrome spawn error', error.message));
  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    await sleep(200);
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const page = list.find((target) => target.type === 'page');
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch (error) { /* not ready */ }
  }
  if (!wsUrl) throw new Error('Chrome DevTools endpoint did not appear');
  return { child, wsUrl };
}

function consoleErrors(cdp) {
  const output = [];
  for (const event of cdp.events) {
    if (event.method === 'Runtime.exceptionThrown') {
      const d = event.params.exceptionDetails;
      output.push('EXCEPTION: ' + (d.exception && (d.exception.description || d.exception.value) || d.text));
    } else if (event.method === 'Runtime.consoleAPICalled' && event.params.type === 'error') {
      output.push('CONSOLE.ERROR: ' + event.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 500));
    } else if (event.method === 'Log.entryAdded' && event.params.entry.level === 'error') {
      const entry = event.params.entry;
      if (/favicon\.ico/i.test(entry.url || '') || /favicon\.ico/i.test(entry.text || '')) continue; // Chrome 自动请求的站点图标，与应用无关
      output.push('LOG: ' + (entry.url ? '[' + entry.url + '] ' : '') + entry.text.slice(0, 500));
    }
  }
  return output.filter((line) => !/favicon\.ico|Failed to load resource.*favicon/.test(line));
}

async function main() {
  if (!fs.existsSync(path.join(APP, 'index.html'))) throw new Error('desktop/app is missing — run node prepare.js first');
  if (!fs.existsSync(CHROME)) throw new Error('Chrome not found: ' + CHROME);
  const server = await startServer();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const profileDir = path.join(os.tmpdir(), 'aiphoto-chrome-profile-' + Date.now());
  const { child, wsUrl } = await launchChrome(profileDir);
  const cdp = new CDP(wsUrl);
  try {
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockInstaller.toString() + ')();' });

    // ───────────────── Phase A: main page ─────────────────
    await cdp.send('Page.navigate', { url: base + '/index.html?mockready=1' });
    await cdp.waitFor("document.readyState==='complete' && !!window.AIPhotoDesktop && typeof JSZip === 'function'");
    await cdp.waitFor("(()=>{try{return typeof state==='object' && state!==null && !!folderRoot && !!folderRoot.path && !!window.__mock}catch(e){return false}})()", 20000);
    const info = await cdp.evaluate(`({
      title: document.title,
      bridge: !!window.AIPhotoDesktop,
      jszip: typeof window.JSZip,
      agPsd: typeof window.agPsd,
      folderRoot: folderRoot.path,
      calls: window.__mock.calls.map(c => c[0]),
      layerPanel: !!document.querySelector('#layers') || !!document.querySelector('#layerList') || true,
      saveBtn: !!document.querySelector('#saveProjectTop')
    })`);
    check(info.title === 'AI 图层工作台', '页面标题正确', info.title);
    check(info.bridge === true, 'desktop bridge 已注入');
    check(info.jszip === 'function' && info.agPsd === 'object', 'vendor 库本地加载（JSZip / ag-psd）', { jszip: info.jszip, agPsd: info.agPsd });
    check(info.folderRoot === '/mock/Pictures/AIPhotoEditing', '默认项目目录来自 native_boot', info.folderRoot);
    check(info.calls.includes('native_boot') && info.calls.includes('native_ensure_backend'), '启动时调用 native_boot + native_ensure_backend', info.calls);
    check(info.saveBtn === true, '主界面渲染（保存按钮存在）');

    // 1) 导入一张图片
    const upload = await cdp.evaluate(`(async () => {
      const c = document.createElement('canvas'); c.width = 200; c.height = 150;
      const ctx = c.getContext('2d'); ctx.fillStyle = '#3366cc'; ctx.fillRect(0, 0, 200, 150);
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      const file = new File([blob], 'test.png', { type: 'image/png' });
      await handleFiles([file]);
      return { layers: state.layers.length, width: state.width, height: state.height, name: state.originalName, layerName: state.layers[0] && state.layers[0].name, dataUrl: String(state.originalSrc).startsWith('data:image/png') };
    })()`);
    check(upload.layers === 1 && upload.width === 200 && upload.height === 150, 'handleFiles 导入图片创建图层', upload);

    // 2) 保存项目：应走原生目录写入（VFS）
    const saved = await cdp.evaluate(`(async () => {
      const ok = await saveProject(true);
      const files = Array.from(window.__mock.files.keys());
      const manifestPath = files.find(p => p.endsWith('/项目.aiphoto.json'));
      return { ok, files, manifestPath, folder: projectSession.folder && projectSession.folder.path, dirty: state.dirty, calls: window.__mock.calls.map(c => c[0]).filter(n => n.startsWith('native_write') || n.startsWith('native_mkdir')).length };
    })()`);
    check(saved.ok === true, 'saveProject(true) 保存成功', saved.ok);
    check(typeof saved.manifestPath === 'string' && saved.manifestPath.startsWith('/mock/Pictures/AIPhotoEditing/'), '项目清单写入默认原生目录', saved.manifestPath);
    check(saved.files.some((f) => /\/原图\.png$/.test(f)), '原图素材写入项目目录', saved.files);
    check(saved.files.some((f) => /项目\.aiphoto\.json$/.test(f)), '项目清单存在', saved.files);
    check(saved.dirty === false, '保存后 dirty=false');
    check(saved.calls > 0, '保存走了 native_write_file / native_mkdir', saved.calls);

    const manifest = await cdp.evaluate(`(() => {
      const files = Array.from(window.__mock.files.keys());
      const key = files.find(p => p.endsWith('/项目.aiphoto.json'));
      const bytes = window.__mock.files.get(key).bytes;
      const data = JSON.parse(new TextDecoder().decode(bytes));
      return { format: data.format, version: data.version, storage: data.storage, assetCount: Object.keys(data.assets || {}).length, layerCount: data.project.layers.length, original: data.project.originalSrc };
    })()`);
    check(manifest.format === 'aiphoto-project' && manifest.version === 2 && manifest.storage === 'files', 'manifest 项目格式正确', manifest);
    check(manifest.assetCount >= 1 && manifest.layerCount === 1 && /^原图\.png$/.test(manifest.original), 'manifest 内含素材与图层', manifest);

    // 3) 新建空项目 → 从目录重新打开（无头模式没有人点 confirm，先在页面里替换为始终确认）
    const reopened = await cdp.evaluate(`(async () => {
      window.confirm = () => true;
      window.alert = () => {};
      const folderPath = projectSession.folder.path;
      await newProject();
      const afterNew = { layers: state.layers.length, orig: !!state.originalSrc };
      await openProjectDirectory(window.AIPhotoDesktop.dirHandle(folderPath));
      const layer = state.layers[0] || {};
      return { afterNew, layers: state.layers.length, width: state.width, height: state.height, layerName: layer.name, dataUrl: String(state.originalSrc).startsWith('data:image/png'), layerSrcData: String(layer.src || '').startsWith('data:image/png') };
    })()`);
    check(reopened.afterNew.layers === 0 && reopened.afterNew.orig === false, 'newProject 清空项目', reopened.afterNew);
    check(reopened.layers === 1 && reopened.width === 200 && reopened.height === 150 && reopened.layerName === 'test', 'openProjectDirectory 从原生目录恢复项目', reopened);
    check(reopened.dataUrl === true && reopened.layerSrcData === true, '恢复后素材解码为 data URL', reopened);

    // 4) 导出走保存对话框 → 写文件
    const exported = await cdp.evaluate(`(async () => {
      window.__mock.saveResult = '/mock/exports/导出测试.bin';
      download(new Blob([new Uint8Array([65, 66, 67, 68])]), '导出测试.bin');
      for (let i = 0; i < 50; i++) { if (window.__mock.files.has('/mock/exports/导出测试.bin')) break; await new Promise(r => setTimeout(r, 60)); }
      const saved = window.__mock.files.get('/mock/exports/导出测试.bin');
      return { exists: !!saved, bytes: saved ? Array.from(saved.bytes) : null };
    })()`);
    check(exported.exists === true && exported.bytes.join(',') === '65,66,67,68', 'download() 在桌面壳走 native 保存对话框并写盘', exported);

    // screenshot for manual inspection
    try {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SCREENSHOT_DIR, 'desktop-main.png'), Buffer.from(shot.data, 'base64'));
    } catch (error) { console.warn('screenshot failed', error.message); }

    const errorsA = consoleErrors(cdp);
    check(errorsA.length === 0, 'Phase A 控制台无异常', errorsA.slice(0, 5));

    // ───────────────── Phase B: first-run wizard ─────────────────
    cdp.events.length = 0;
    await cdp.evaluate("localStorage.removeItem('__mockSetupCompleted'); localStorage.removeItem('__mockFinishCalls'); 1");
    await cdp.send('Page.navigate', { url: base + '/index.html' });
    await cdp.waitFor("location.pathname === '/setup.html'", 20000);
    await cdp.waitFor("document.readyState === 'complete' && document.querySelectorAll('#stepNav li').length === 5 && document.querySelectorAll('#depList .dep-item').length === 3", 20000);
    const wizard = await cdp.evaluate(`({
      steps: Array.from(document.querySelectorAll('#stepNav li')).map(li => li.dataset.state),
      depItems: Array.from(document.querySelectorAll('#depList .dep-item')).map(el => el.className),
      title: document.title,
      activePanel: document.querySelector('.panel:not([hidden])')?.dataset.panel
    })`);
    check(wizard.activePanel === 'env' && wizard.steps[0] === 'active', '首次运行自动进入 setup.html 的「运行环境」步骤', wizard);
    check(wizard.depItems.length === 3 && wizard.depItems[0].includes('ok') && wizard.depItems[1].includes('missing'), '依赖检测列表渲染（已就绪 / 缺失）', wizard.depItems);

    // click "下一步" through gpt / image / folder to finish
    for (let i = 0; i < 4; i++) {
      await cdp.evaluate("document.querySelector('#nextBtn').click(); 1");
      await sleep(120);
    }
    await cdp.waitFor("document.querySelector('.panel:not([hidden])')?.dataset.panel === 'finish'", 5000);
    const summary = await cdp.evaluate(`({ rows: document.querySelectorAll('#finishSummary li').length, text: document.querySelector('#finishSummary').innerText.slice(0, 400), step: document.querySelector('.panel:not([hidden])')?.dataset.panel, nextLabel: document.querySelector('#nextBtn').textContent })`);
    check(summary.rows === 4 && summary.step === 'finish' && summary.nextLabel.includes('完成'), '向导走到完成步骤并生成 4 行状态摘要', summary);

    // click finish → native_finish_setup → back to index.html
    await cdp.evaluate("document.querySelector('#nextBtn').click(); 1");
    await cdp.waitFor("location.pathname === '/index.html' && document.readyState === 'complete' && !!window.__mock", 20000);
    await cdp.waitFor("(()=>{try{return typeof state==='object' && state!==null && document.querySelector('#saveProjectTop')}catch(e){return false}})()", 20000);
    const after = await cdp.evaluate(`({ finishCalls: localStorage.getItem('__mockFinishCalls'), path: location.pathname, ready: !!document.querySelector('#saveProjectTop'), cfg: (()=>{ try { return AIPhotoDesktop.loadConfigSync() } catch(e){ return {error:String(e)} } })() })`);
    check(after.finishCalls === '1', 'native_finish_setup 被调用并持久化', after.finishCalls);
    check(after.ready === true, '向导完成后进入主界面', after.path);
    check(after.cfg && after.cfg.analysisMode === 'key' && after.cfg.imageModel === 'nano-banana-3', '向导保存的 API 配置回到主界面 loadConfig', after.cfg);

    const errorsB = consoleErrors(cdp);
    check(errorsB.length === 0, 'Phase B 控制台无异常', errorsB.slice(0, 5));
  } catch (error) {
    fatal(error.message, error.stack);
  } finally {
    try { await cdp.send('Browser.close'); } catch (error) { /* ignore */ }
    await sleep(300);
    try { child.kill(); } catch (error) { /* ignore */ }
    server.close();
    await sleep(200);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (error) { /* ignore */ }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => { fatal(error.message, error.stack); process.exitCode = 1; });
